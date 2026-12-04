/**
 * Settings → Models API (settings-and-models wave, WP1, 2026-10-24).
 *
 * End-to-end through the real router: every case seeds a PA_HOME (config.yaml,
 * quota-state/, rate-limit-state.json, opencode-model-health.json, logs/) and
 * drives GET/PATCH over HTTP-shaped requests, so what is asserted is the same
 * path the PWA will hit — not a private helper's return value.
 *
 * What must hold, in the operator's terms:
 *  - every CLI in `config.yaml` appears, with its declared/pinned/observed
 *    models and whatever live facts this machine actually has;
 *  - a quota number always carries its age, and a STALE number never becomes a
 *    status chip;
 *  - a PATCH writes exactly the toggles it was given (additively), GET reflects
 *    them, and a malformed body is rejected BEFORE the file is touched;
 *  - a missing or corrupt prefs/config/quota file degrades to "everything on",
 *    never to an error page.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createRouter, type ApiResponse, type RouteDeps } from '../routes.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';
import type { VoiceInboxConfig } from '../config.js';
import { buildSettingsModelsSnapshot } from '../settings-models.js';
import type { SettingsModelsSnapshot, SettingsModelRow } from '../settings-models.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-settings-models';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  cleanup: () => void;
}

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
  - name: claude
    command: claude.exe
    priority: 4
    args:
      - -p
      - --model
      - sonnet
    tunables:
      model:
        description: no declared list on this worker
  - name: kilo
    command: kilo
    priority: 9
    manual_only: true
    args:
      - run
      - --model
      - kilo/kilo-auto/free
  - name: opencode
    command: node
    priority: 8
    manual_only: true
    args:
      - run
`;

interface HomeOptions {
  configYaml?: string | null;
  quota?: Record<string, unknown> | null;
  rateLimits?: Record<string, unknown> | null;
  health?: Record<string, unknown> | null;
  usage?: unknown[];
  metas?: Array<{ worker: string; extraArgs: string[]; stamp: string }>;
  prefs?: string;
  /** `~/.pa/model-catalog.json` — omitted (default) writes nothing; null is
   *  the same (kept for symmetry with the other nullable fixtures); a string
   *  is written VERBATIM (corrupt-payload fixtures). */
  catalog?: Record<string, unknown> | string | null;
}

function makeHome(opts: HomeOptions = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'vi-settings-models-'));
  const configYaml = opts.configYaml === undefined ? CONFIG_YAML : opts.configYaml;
  if (configYaml !== null) writeFileSync(join(dir, 'config.yaml'), configYaml, 'utf8');

  if (opts.quota !== null) {
    const quota = opts.quota ?? {
      agy: {
        schemaVersion: 1,
        worker: 'agy',
        at: new Date(Date.now() - 10 * MIN).toISOString(),
        source: 'provider-api',
        windows: [
          { minutes: 300, label: '5h', usedPct: 12.5, resetsAt: null },
          { minutes: 10080, label: '7d', usedPct: 40.1, resetsAt: new Date(Date.now() + 2 * DAY).toISOString() },
        ],
        headroom: 0.6,
        confidence: 'measured',
      },
    };
    mkdirSync(join(dir, 'quota-state'), { recursive: true });
    for (const [worker, file] of Object.entries(quota)) {
      writeFileSync(join(dir, 'quota-state', `${worker}.json`), JSON.stringify(file), 'utf8');
    }
  }

  if (opts.rateLimits !== null) {
    writeFileSync(
      join(dir, 'rate-limit-state.json'),
      JSON.stringify(opts.rateLimits ?? {}),
      'utf8'
    );
  }

  if (opts.health !== null) {
    writeFileSync(
      join(dir, 'opencode-model-health.json'),
      JSON.stringify(
        opts.health ?? {
          models: {
            'opencode/mimo-v2.6-flash-free': { fails: 0, nextOkAt: 0 },
            'opencode/glm-5.3-flash-free': { fails: 1, nextOkAt: Date.now() + 3 * HOUR },
          },
          catalog: ['opencode/mimo-v2.6-flash-free', 'opencode/glm-5.3-flash-free'],
        }
      ),
      'utf8'
    );
  }

  if (opts.usage !== undefined) {
    mkdirSync(join(dir, 'logs'), { recursive: true });
    writeFileSync(
      join(dir, 'logs', 'usage.jsonl'),
      opts.usage.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );
  }

  for (const meta of opts.metas ?? []) {
    const skillDir = join(dir, 'logs', 'skill-demo');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, `${meta.stamp}.meta`),
      JSON.stringify({ worker: meta.worker, extraArgs: meta.extraArgs }),
      'utf8'
    );
  }

  if (opts.prefs !== undefined) writeFileSync(join(dir, 'model-prefs.json'), opts.prefs, 'utf8');

  if (opts.catalog !== undefined && opts.catalog !== null) {
    const raw = typeof opts.catalog === 'string' ? opts.catalog : JSON.stringify(opts.catalog);
    writeFileSync(join(dir, 'model-catalog.json'), raw, 'utf8');
  }
  return dir;
}

function makeFixture(home: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-settings-models-db-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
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
    pushStorageDir: join(dir, 'push-storage'),
  };
  return {
    dir,
    db,
    handle: createRouter(deps),
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PA_HOME;
  process.env.PA_HOME = home;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prev;
  });
}

function authToken(fx: Fixture): string {
  const tenant = upsertTenant(fx.db, {
    telegramUserId: 424242,
    telegramChatId: -1001234567890,
    displayName: 'Op',
  });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return `Bearer ${token}`;
}

function req(
  method: string,
  path: string,
  opts: { auth?: string; json?: unknown; rawBody?: string } = {}
): Parameters<ReturnType<typeof createRouter>>[0] {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  let body = Buffer.alloc(0);
  if (opts.rawBody !== undefined) {
    body = Buffer.from(opts.rawBody, 'utf8');
    headers['content-type'] = 'application/json';
  } else if (opts.json !== undefined) {
    body = Buffer.from(JSON.stringify(opts.json), 'utf8');
    headers['content-type'] = 'application/json';
  }
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body,
    remoteAddress: '203.0.113.9',
  };
}

function snapshotOf(res: ApiResponse): SettingsModelsSnapshot {
  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  const body = res.body as SettingsModelsSnapshot & { ok: boolean };
  assert.equal(body.ok, true);
  return body;
}

function workerOf(snap: SettingsModelsSnapshot, id: string) {
  const worker = snap.workers.find((w) => w.id === id);
  assert.ok(worker, `worker ${id} missing from ${snap.workers.map((w) => w.id).join(',')}`);
  return worker;
}

describe('GET /api/v1/settings/models', () => {
  it('lists every CLI in config order with declared + pinned models, quota age and cost', async () => {
    const home = makeHome({
      usage: [
        { ts: new Date(Date.now() - HOUR).toISOString(), worker: 'agy', resource: 'skill-a', tokensIn: 1000, tokensOut: 200 },
        { ts: new Date(Date.now() - 8 * DAY).toISOString(), worker: 'agy', resource: 'skill-a', tokensIn: 999999, tokensOut: 1 },
      ],
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth })));

        assert.deepEqual(
          snap.workers.map((w) => w.id),
          ['agy', 'claude', 'kilo', 'opencode'],
          'roster order is config order'
        );
        assert.equal(snap.summary.clis_total, 4);
        assert.equal(snap.summary.clis_enabled, 4);
        assert.equal(snap.summary.all_on, true);
        assert.equal(snap.summary.models_total, 6);

        const agy = workerOf(snap, 'agy');
        assert.deepEqual(agy.models.map((m) => m.id), ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium']);
        assert.equal(agy.models[0].sources.includes('declared'), true);
        assert.equal(agy.models[0].is_default, true, 'the config pins gemini-3.8-flash-high');
        assert.equal(agy.models[0].key, 'agy/gemini-3.8-flash-high');
        assert.equal(agy.models[0].enabled, true);
        assert.equal(agy.models_note, '2 declared in config.yaml');
        assert.equal(agy.status.kind, 'ready');

        // Quota: value AND age, both present.
        assert.equal(agy.quota.available, true);
        assert.equal(agy.quota.source, 'provider-api');
        assert.equal(agy.quota.stale, false);
        assert.deepEqual(agy.quota.windows.map((w) => w.label), ['5h', '7d']);
        assert.equal(agy.quota.windows[1].used_pct, 40.1);
        assert.ok(typeof agy.quota.age_ms === 'number' && agy.quota.age_ms >= 9 * MIN);
        assert.ok(agy.quota.measured_at !== null);

        // Cost counts the last 7 days only — the 8-day-old record is excluded.
        assert.ok(agy.cost, 'agy has usage in the window');
        assert.equal(agy.cost?.runs, 1);
        assert.equal(agy.cost?.tokens, 1200);
        assert.equal(agy.cost?.window_days, 7);

        // A worker with a pinned model but no declared list still lists it.
        const claude = workerOf(snap, 'claude');
        assert.deepEqual(claude.models.map((m) => m.id), ['sonnet']);
        assert.equal(claude.models[0].is_default, true);
        assert.equal(claude.models_note, 'pinned model only — no declared list');

        // No quota source at all: one honest line, no invented bar.
        assert.equal(claude.quota.available, false);
        assert.equal(claude.quota.windows.length, 0);

        // opencode carries the free-model catalog + the per-model limit.
        const opencode = workerOf(snap, 'opencode');
        assert.equal(opencode.models_total, 2);
        assert.equal(opencode.status.kind, 'manual-only');
        const limited = opencode.models.find((m) => m.id === 'glm-5.3-flash-free');
        assert.ok(limited?.limited_until, 'per-model limit surfaces as limited_until');
        assert.equal(limited?.free, true);
        assert.equal(opencode.models.find((m) => m.id === 'mimo-v2.6-flash-free')?.limited_until, null);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('surfaces a live cooldown as the status chip, with its reason and until', async () => {
    const until = new Date(Date.now() + 2 * HOUR).toISOString();
    const home = makeHome({
      rateLimits: {
        agy: {
          cooldown_until: until,
          last_event: new Date().toISOString(),
          reason: '[quota-exhausted] 5h window is spent',
          classification: 'quota-exhausted',
        },
        claude: {
          cooldown_until: new Date(Date.now() - HOUR).toISOString(),
          last_event: new Date(Date.now() - 2 * HOUR).toISOString(),
          reason: 'expired cooldown must not surface',
          classification: 'quota-exhausted',
        },
      },
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const agy = workerOf(snap, 'agy');
        assert.equal(agy.status.kind, 'out-of-quota');
        assert.equal(agy.status.label, 'Out of quota');
        assert.equal(agy.status.until, until);
        assert.equal(agy.cooldown?.classification, 'quota-exhausted');

        const claude = workerOf(snap, 'claude');
        assert.equal(claude.cooldown, null, 'an expired cooldown is not a live fact');
        assert.equal(claude.status.kind, 'ready');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('never turns a stale quota reading into a chip', async () => {
    const home = makeHome({
      quota: {
        agy: {
          schemaVersion: 1,
          worker: 'agy',
          at: new Date(Date.now() - 3 * HOUR).toISOString(),
          source: 'provider-api',
          windows: [{ minutes: 10080, label: '7d', usedPct: 100, resetsAt: null }],
          headroom: 0,
          confidence: 'measured',
        },
      },
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const agy = workerOf(snap, 'agy');
        assert.equal(agy.quota.stale, true, 'older than the 60-minute provider-api limit');
        assert.equal(agy.quota.windows[0].used_pct, 100, 'the number is still shown');
        assert.equal(agy.status.kind, 'ready', 'but it is not promoted into a chip');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('mining `.meta` run metadata adds observed models', async () => {
    const home = makeHome({
      metas: [{ worker: 'claude', extraArgs: ['--model', 'claude-opus-4-6', '-p'], stamp: '20261020-101010-ab12cd' }],
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const claude = workerOf(snap, 'claude');
        assert.deepEqual(claude.models.map((m) => m.id).sort(), ['claude-opus-4-6', 'sonnet']);
        const observed = claude.models.find((m) => m.id === 'claude-opus-4-6');
        assert.deepEqual(observed?.sources, ['observed']);
        assert.equal(observed?.is_default, false);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('answers a 200 with an empty roster when config.yaml is missing', async () => {
    const home = makeHome({ configYaml: null, quota: null, health: null });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        assert.deepEqual(snap.workers, []);
        assert.deepEqual(snap.summary, {
          clis_total: 0,
          clis_enabled: 0,
          models_total: 0,
          models_enabled: 0,
          models_deprecated: 0,
          all_on: true,
        });
      });
    } finally {
      fx.cleanup();
    }
  });

  it('requires a session (401 without a Bearer token)', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const res = await fx.handle(req('GET', '/api/v1/settings/models'));
        assert.equal(res.status, 401);
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe('PATCH /api/v1/settings/models', () => {
  it('persists one model toggle to model-prefs.json and reflects it in the same response', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        const res = await fx.handle(
          req('PATCH', '/api/v1/settings/models', {
            auth,
            json: { model: { 'agy/gemini-3.8-flash-medium': false } },
          })
        );
        const snap = snapshotOf(res);
        assert.deepEqual((res.body as { changed: string[] }).changed, ['model:agy/gemini-3.8-flash-medium']);

        const onDisk = JSON.parse(readFileSync(join(home, 'model-prefs.json'), 'utf8'));
        assert.deepEqual(onDisk, { cli: {}, model: { 'agy/gemini-3.8-flash-medium': false } });

        const agy = workerOf(snap, 'agy');
        assert.equal(agy.models.find((m) => m.id === 'gemini-3.8-flash-medium')?.enabled, false);
        assert.equal(agy.models.find((m) => m.id === 'gemini-3.8-flash-high')?.enabled, true);
        assert.equal(agy.models_enabled, 1);
        assert.equal(snap.summary.models_enabled, snap.summary.models_total - 1);
        assert.equal(snap.summary.all_on, false);

        // GET is the same read the PATCH response just served.
        const again = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth })));
        assert.deepEqual(again.summary, snap.summary);
        assert.equal(
          workerOf(again, 'agy').models.find((m) => m.id === 'gemini-3.8-flash-medium')?.enabled,
          false
        );
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a CLI master toggle sets the switch without rewriting its models', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        const snap = snapshotOf(
          await fx.handle(req('PATCH', '/api/v1/settings/models', { auth, json: { cli: { agy: false } } }))
        );
        const agy = workerOf(snap, 'agy');
        assert.equal(agy.enabled, false);
        assert.equal(agy.models_enabled, agy.models_total, 'models keep their own state');
        assert.equal(snap.summary.clis_enabled, 3);
        assert.equal(snap.summary.all_on, false);
        assert.deepEqual(JSON.parse(readFileSync(join(home, 'model-prefs.json'), 'utf8')), {
          cli: { agy: false },
          model: {},
        });
      });
    } finally {
      fx.cleanup();
    }
  });

  it('merges additively — an unrelated existing pref survives a later PATCH', async () => {
    const home = makeHome({
      prefs: JSON.stringify({ cli: { kilo: false }, model: { 'kilo/kilo/kilo-auto/free': false } }),
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        const snap = snapshotOf(
          await fx.handle(req('PATCH', '/api/v1/settings/models', { auth, json: { model: { 'claude/sonnet': false } } }))
        );
        const onDisk = JSON.parse(readFileSync(join(home, 'model-prefs.json'), 'utf8'));
        assert.deepEqual(onDisk, {
          cli: { kilo: false },
          model: { 'kilo/kilo/kilo-auto/free': false, 'claude/sonnet': false },
        });
        assert.equal(workerOf(snap, 'kilo').enabled, false);
        assert.equal(workerOf(snap, 'claude').models[0].enabled, false);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('rejects malformed bodies with a 400 before touching the file', async () => {
    const home = makeHome({ prefs: '{"cli":{},"model":{}}\n' });
    const fx = makeFixture(home);
    const before = readFileSync(join(home, 'model-prefs.json'), 'utf8');
    const cases: Array<{ label: string; body?: unknown; raw?: string }> = [
      { label: 'empty object', body: {} },
      { label: 'array body', raw: '[1,2]' },
      { label: 'unknown field', body: { foo: 1 } },
      { label: 'non-boolean value', body: { cli: { agy: 'yes' } } },
      { label: 'unknown cli', body: { cli: { nope: false } } },
      { label: 'model key without a slash', body: { model: { gemini: false } } },
      { label: 'model key with an unknown cli', body: { model: { 'nope/x': false } } },
      { label: 'cli not an object', body: { cli: false } },
    ];
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        for (const testCase of cases) {
          const res = await fx.handle(
            req('PATCH', '/api/v1/settings/models', {
              auth,
              ...(testCase.raw !== undefined ? { rawBody: testCase.raw } : { json: testCase.body }),
            })
          );
          assert.equal(res.status, 400, `${testCase.label} must be a 400`);
          assert.equal((res.body as { ok: boolean }).ok, false, testCase.label);
          assert.equal(
            readFileSync(join(home, 'model-prefs.json'), 'utf8'),
            before,
            `${testCase.label} must not touch the file`
          );
        }
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a corrupt prefs file reads as all-on and is repaired by the next PATCH', async () => {
    const home = makeHome({ prefs: '{"cli": {"agy": ' });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        const before = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth })));
        assert.equal(before.summary.all_on, true, 'unreadable prefs mean everything enabled');

        const after = snapshotOf(
          await fx.handle(req('PATCH', '/api/v1/settings/models', { auth, json: { model: { 'agy/gemini-3.8-flash-high': false } } }))
        );
        assert.equal(
          JSON.parse(readFileSync(join(home, 'model-prefs.json'), 'utf8')).model['agy/gemini-3.8-flash-high'],
          false
        );
        assert.equal(workerOf(after, 'agy').models[0].enabled, false);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('answers 405 for other methods and 401 without a session', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        assert.equal((await fx.handle(req('POST', '/api/v1/settings/models', { auth, json: {} }))).status, 405);
        assert.equal(
          (await fx.handle(req('PATCH', '/api/v1/settings/models', { json: { cli: { agy: false } } }))).status,
          401
        );
        assert.equal(
          existsSync(join(home, 'model-prefs.json')),
          false,
          'an unauthenticated PATCH writes nothing'
        );
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe('GET /api/v1/settings/models — the cli-model-catalog (2026-10-26)', () => {
  /** The casts keep the catalog-era fields explicit at the seam while the
   *  base types evolve; every assertion still drives the REAL router. */
  type Row = SettingsModelRow & { deprecated?: boolean };
  type Worker = ReturnType<typeof workerOf> & { models_deprecated?: number };
  type Summary = SettingsModelsSnapshot['summary'] & { models_deprecated?: number };

  const CATALOG = {
    version: 1,
    generatedAt: new Date().toISOString(),
    workers: {
      agy: { live: ['gemini-3.8-flash-high'], source: 'test static catalog (2026-10-26)', probed: false },
    },
    deprecated: {},
  };

  it('a catalogued worker gains the fifth source, retired rows and live-only counts', async () => {
    const home = makeHome({ catalog: CATALOG });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const agy = workerOf(snap, 'agy') as Worker;

        assert.deepEqual(
          agy.models.map((m) => m.id),
          ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium'],
          'catalog ids merge into the existing union without reordering it'
        );
        const live = agy.models[0] as Row;
        assert.deepEqual(
          live.sources,
          ['declared', 'pinned', 'cli-catalog'],
          'the catalog merges as the fifth source behind the config sources'
        );
        assert.notEqual(live.deprecated, true, 'a model the catalog still lists is current');
        const retired = agy.models[1] as Row;
        assert.equal(retired.deprecated, true, 'declared-but-not-current → deprecated');
        assert.equal((retired.sources as string[]).includes('cli-catalog'), false);

        // Counts are live-only; the retired row rides alongside.
        assert.equal(agy.models_total, 1);
        assert.equal(agy.models_enabled, 1, 'a retired row never counts toward on/off');
        assert.equal(agy.models_deprecated, 1);
        assert.equal(agy.models_note, '1 current · 1 retired (kept for history)');

        const summary = snap.summary as Summary;
        assert.equal(summary.models_deprecated, 1);
        assert.equal(
          summary.models_total,
          snap.workers.reduce((n, w) => n + w.models_total, 0),
          'summary model counts are live-only'
        );
        assert.equal(summary.all_on, true, 'a retired row never breaks all-on');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a worker with no catalog entry is never flagged retired', async () => {
    const home = makeHome({ catalog: CATALOG });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const claude = workerOf(snap, 'claude') as Worker;
        assert.deepEqual(
          (claude.models as Row[]).map((m) => m.deprecated),
          [undefined],
          'no deprecation guesses from nothing'
        );
        assert.equal(claude.models_note, 'pinned model only — no declared list', 'note unchanged');
        assert.equal(claude.models_deprecated, 0);

        const opencode = workerOf(snap, 'opencode') as Worker;
        assert.equal(
          (opencode.models as Row[]).every((m) => m.deprecated !== true),
          true,
          'the health-catalog source alone never retires a row'
        );
      });
    } finally {
      fx.cleanup();
    }
  });

  it('tolerant reader: missing, corrupt and wrong-version catalog files change nothing', async () => {
    for (const catalog of [undefined, null, '{"version":1,corrupt', { version: 2, workers: { agy: { live: ['x'], source: 's', probed: false } } }, '{"version":1,"workers":{"agy":{"live":[],"source":"s","probed":false}}}' ]) {
      const home = makeHome(catalog === undefined ? {} : { catalog: catalog as Record<string, unknown> | null });
      const fx = makeFixture(home);
      try {
        await withHome(home, async () => {
          const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
          const agy = workerOf(snap, 'agy') as Worker;
          assert.deepEqual(
            (agy.models as Row[]).map((m) => m.deprecated),
            [undefined, undefined],
            `catalog fixture ${catalog === undefined ? '<absent>' : JSON.stringify(catalog).slice(0, 24)} flags nothing`
          );
          assert.equal(agy.models_note, '2 declared in config.yaml', 'note unchanged without a catalog');
          assert.equal((snap.summary as Summary).models_deprecated, 0);
        });
      } finally {
        fx.cleanup();
      }
    }
  });
});
// ---------------------------------------------------------------------------
// Pooled quota on a merged worker (2026-10-26)
//
// agy and agyc are ONE worker now: one quota file carries the gemini pool and
// the claude/gpt "3p" pool, each with its own 5-hour and weekly limits. The
// chip must not read "Out of quota" while one family still has room — and the
// page must still say which family is spent.
// ---------------------------------------------------------------------------

/** `atMs` seeds the reading's own timestamp — callers that seed the snapshot's
 *  `nowMs` must stamp the fixture relative to THAT clock, or the seeded clock
 *  reads the file as >60 min old and the quota silently goes stale. */
function mergedAgyQuota(
  gemini: Array<Record<string, unknown>>,
  threep: Array<Record<string, unknown>>,
  atMs: number = Date.now() - 5 * MIN,
): Record<string, unknown> {
  return {
    agy: {
      schemaVersion: 1,
      worker: 'agy',
      at: new Date(atMs).toISOString(),
      source: 'provider-api',
      windows: [
        ...gemini.map((w) => ({ ...w, label: `Gemini Models/${String(w.label)}` })),
        ...threep.map((w) => ({ ...w, label: `Claude and GPT models/${String(w.label)}` })),
      ],
      headroom: 0.6,
      confidence: 'measured',
    },
  };
}

describe('GET /api/v1/settings/models — pooled quota (merged agy)', () => {
  it('one spent family leaves the worker Ready, with no detail line repeating the full bar', async () => {
    // Seed the snapshot clock at 10:00 local: the +3h reset is then guaranteed
    // same-day (a bare Date.now()+3h crosses midnight whenever it runs late,
    // and the reset label grows a day part). The fixture's own `at` rides the
    // seeded clock so the reading stays fresh for the builder.
    const base = new Date();
    const nowMs = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 10, 0, 0, 0).getTime();
    const resets = new Date(nowMs + 3 * HOUR);
    const home = makeHome({
      quota: mergedAgyQuota(
        [
          { minutes: 300, label: '5h', usedPct: 100, resetsAt: resets.toISOString(), pool: 'gemini' },
          { minutes: 10080, label: 'weekly', usedPct: 54.6, resetsAt: new Date(nowMs + 4 * DAY).toISOString(), pool: 'gemini' },
        ],
        [
          { minutes: 300, label: '5h', usedPct: 40, resetsAt: null, pool: '3p' },
          { minutes: 10080, label: 'weekly', usedPct: 12, resetsAt: null, pool: '3p' },
        ],
        nowMs - 5 * MIN,
      ),
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = await buildSettingsModelsSnapshot({ home, nowMs });
        const agy = workerOf(snap, 'agy');
        assert.equal(agy.status.kind, 'ready', 'the claude/gpt family still has room');
        assert.equal(agy.status.label, 'Ready');
        // 2026-11-15: no "Gemini Models spent — resets …" line — the spent
        // family's bar reads 100% with its reset time under it already.
        assert.equal(agy.status.detail, null);
        assert.equal(agy.status.until, null);
        const spent = agy.quota.windows.find((w) => w.pool === 'gemini' && w.used_pct >= 100);
        assert.equal(spent?.resets_at, resets.toISOString(), 'the reset time reaches the bar itself');
        // The pools reach the page, so the bars can be grouped by family
        // (windows stay ordered shortest-first, so the pools interleave).
        assert.deepEqual(agy.quota.windows.map((w) => w.pool), ['gemini', '3p', 'gemini', '3p']);
        assert.equal(agy.quota.windows.length, 4);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('every family spent is still Out of quota, exactly as before', async () => {
    const home = makeHome({
      quota: mergedAgyQuota(
        [
          { minutes: 300, label: '5h', usedPct: 100, resetsAt: null, pool: 'gemini' },
          { minutes: 10080, label: 'weekly', usedPct: 20, resetsAt: null, pool: 'gemini' },
        ],
        [
          { minutes: 300, label: '5h', usedPct: 100, resetsAt: null, pool: '3p' },
          { minutes: 10080, label: 'weekly', usedPct: 30, resetsAt: null, pool: '3p' },
        ],
      ),
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const agy = workerOf(snap, 'agy');
        assert.equal(agy.status.kind, 'out-of-quota');
        assert.equal(agy.status.detail, '100% used');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a weekly window spent in every family reads as the weekly limit', async () => {
    const home = makeHome({
      quota: mergedAgyQuota(
        [
          { minutes: 10080, label: 'weekly', usedPct: 100, resetsAt: null, pool: 'gemini' },
          { minutes: 300, label: '5h', usedPct: 10, resetsAt: null, pool: 'gemini' },
        ],
        [
          { minutes: 10080, label: 'weekly', usedPct: 100, resetsAt: null, pool: '3p' },
          { minutes: 300, label: '5h', usedPct: 10, resetsAt: null, pool: '3p' },
        ],
      ),
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        assert.equal(workerOf(snap, 'agy').status.kind, 'weekly-limit');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('unstamped windows keep the old rule — one spent window is out, whatever the mix', async () => {
    const home = makeHome({
      quota: {
        agy: {
          schemaVersion: 1,
          worker: 'agy',
          at: new Date(Date.now() - 5 * MIN).toISOString(),
          source: 'provider-api',
          windows: [
            { minutes: 300, label: 'Gemini Models/5h', usedPct: 100, resetsAt: null, pool: 'gemini' },
            { minutes: 300, label: 'legacy 5h', usedPct: 0, resetsAt: null },
          ],
          headroom: 0,
          confidence: 'measured',
        },
      },
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const agy = workerOf(snap, 'agy');
        assert.equal(agy.status.kind, 'out-of-quota', 'an unattributable spent window stays conservative');
        assert.deepEqual(agy.quota.windows.map((w) => w.pool), ['gemini', null]);
      });
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Catalog aliases, folded [1m] variants, details labels/free flags (2026-10-28)
//
// An alias id stays a valid `--model` input and stays in `live` for routing,
// but is NOT a separate model on the page: it is dropped, and `<base>[1m]`
// aliases fold into the base row's toggle_keys so one toggle disables both
// dispatch forms. Family slugs (`swe-2`) are dropped the same way.
// ---------------------------------------------------------------------------

const ALIAS_CONFIG = `workers:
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
  - name: zclaude
    command: zclaude.cmd
    priority: 2
    args:
      - -p
      - --model
      - glm-5.3
    tunables:
      model:
        values:
          - glm-5.3
          - glm-5.3[1m]
          - glm-4.7
          - glm-5-turbo
          - fable
          - opus
          - sonnet
          - haiku
  - name: claude
    command: claude.exe
    priority: 4
    args:
      - -p
      - --model
      - sonnet
  - name: devin
    command: devin.cmd
    priority: 5
    args:
      - models
`;

type AliasRow = SettingsModelRow;
type AliasWorker = ReturnType<typeof workerOf>;

function aliasCatalogFixture(): Record<string, unknown> {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    workers: {
      zclaude: {
        live: ['glm-5.3', 'glm-5.3-flash', 'glm-5.3[1m]', 'glm-5.3-flash[1m]', 'fable', 'opus', 'sonnet', 'haiku'],
        aliases: ['glm-5.3[1m]', 'glm-5.3-flash[1m]', 'fable', 'opus', 'sonnet', 'haiku'],
        source: 'test static catalog (2026-10-28)',
        probed: false,
      },
      devin: {
        live: ['swe-2-high', 'swe-2-medium', 'swe-2-max', 'swe-2'],
        aliases: ['swe-2'],
        details: {
          'swe-2-high': { label: 'SWE 2 High', family: 'SWE-2', free: true },
          'swe-2-medium': { label: 'SWE 2 Medium', family: 'SWE-2', free: true },
          'swe-2-max': { label: 'SWE 2 Max', family: 'SWE-2' },
        },
        source: 'test probe: devin models',
        probed: true,
      },
      claude: {
        live: ['opus', 'sonnet', 'haiku', 'fable', 'claude-opus-5-5'],
        aliases: ['opus', 'sonnet', 'haiku', 'fable'],
        source: 'test static catalog (2026-10-28)',
        probed: false,
      },
    },
    deprecated: {},
  };
}

describe('GET /api/v1/settings/models — aliases, folded variants, details (2026-10-28)', () => {
  it('zclaude: alias ids are not rows; [1m] folds into the base row toggle_keys', async () => {
    const home = makeHome({ configYaml: ALIAS_CONFIG, catalog: aliasCatalogFixture() });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const zc = workerOf(snap, 'zclaude') as AliasWorker;

        // Exactly two visible live rows: glm-5.3 and glm-5.3-flash. The
        // declared-but-alias ids (glm-5.3[1m], fable, opus, sonnet, haiku)
        // and the catalog-only aliases (glm-5.3-flash[1m]) are NOT rows.
        const live = zc.models.filter((m) => (m as AliasRow).deprecated !== true);
        assert.deepEqual(
          live.map((m) => m.id),
          ['glm-5.3', 'glm-5.3-flash'],
          'aliases are dropped from the row list, catalog order kept'
        );
        for (const alias of ['fable', 'opus', 'sonnet', 'haiku', 'glm-5.3[1m]', 'glm-5.3-flash[1m]']) {
          assert.equal(
            zc.models.some((m) => m.id === alias),
            false,
            `${alias} is an alias — no row`
          );
        }

        // The declared-but-retired ids stay, flagged deprecated.
        const retired = zc.models.filter((m) => (m as AliasRow).deprecated === true);
        assert.deepEqual(retired.map((m) => m.id), ['glm-4.7', 'glm-5-turbo']);
        assert.equal(zc.models_total, 2);
        assert.equal(zc.models_deprecated, 2);

        // The [1m] variant folds onto the base row.
        const base = live[0];
        assert.deepEqual(base.variants, ['glm-5.3[1m]']);
        assert.deepEqual(base.toggle_keys, ['zclaude/glm-5.3', 'zclaude/glm-5.3[1m]']);
        assert.equal(base.is_default, true, 'the pinned model is the base id');
        const flash = live[1];
        assert.deepEqual(flash.variants, ['glm-5.3-flash[1m]']);
        assert.deepEqual(flash.toggle_keys, ['zclaude/glm-5.3-flash', 'zclaude/glm-5.3-flash[1m]']);
        const retiredRow = retired[0] as AliasRow;
        assert.deepEqual(retiredRow.toggle_keys, ['zclaude/glm-4.7'], 'retired rows carry their single key');
        assert.equal(retiredRow.variants, undefined);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('devin: a family-slug alias is dropped; details carry labels, family and free', async () => {
    const home = makeHome({ configYaml: ALIAS_CONFIG, catalog: aliasCatalogFixture() });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const devin = workerOf(snap, 'devin') as AliasWorker;

        assert.deepEqual(
          devin.models.map((m) => m.id),
          ['swe-2-high', 'swe-2-medium', 'swe-2-max'],
          'the family slug swe-2 is an alias — no row'
        );
        assert.deepEqual(devin.models.map((m) => m.free), [true, true, false], 'free comes from details');
        assert.deepEqual(devin.models.map((m) => m.label), ['SWE 2 High', 'SWE 2 Medium', 'SWE 2 Max']);
        assert.equal(devin.models.every((m) => m.family === 'SWE-2'), true);
        assert.equal(devin.models_free, 2);
        assert.equal(devin.models_paid, 1);
        assert.equal(devin.models_total, 3);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('claude: a leftover pref for an unlisted model neither crashes nor produces a row', async () => {
    const home = makeHome({
      configYaml: ALIAS_CONFIG,
      catalog: aliasCatalogFixture(),
      prefs: JSON.stringify({ cli: {}, model: { 'claude/bonsai-2-27b': false } }),
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const claude = workerOf(snap, 'claude') as AliasWorker;
        assert.equal(
          claude.models.some((m) => m.id === 'bonsai-2-27b'),
          false,
          'no row for the retired bonsai id'
        );
        // sonnet is BOTH a config pin and a catalog alias here — the alias
        // drop wins, so the visible rows are the concrete catalog ids.
        assert.deepEqual(claude.models.map((m) => m.id), ['claude-opus-5-5']);
        assert.equal(claude.models_total, 1);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a worker with no catalog entry keeps its declared rows and single toggle_keys', async () => {
    const home = makeHome({ configYaml: ALIAS_CONFIG, catalog: aliasCatalogFixture() });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const agy = workerOf(snap, 'agy') as AliasWorker;
        assert.deepEqual(
          agy.models.map((m) => m.id),
          ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium'],
          'the declared list is preserved verbatim'
        );
        assert.deepEqual(agy.models.map((m) => m.toggle_keys), [
          ['agy/gemini-3.8-flash-high'],
          ['agy/gemini-3.8-flash-medium'],
        ]);
        assert.equal(agy.models.every((m) => m.variants === undefined), true);
        assert.equal(agy.models.every((m) => m.family === undefined), true);
        assert.equal(agy.models.every((m) => m.label === m.id), true, 'labels fall back to the id');
        assert.equal(agy.models_free, 0);
        assert.equal(agy.models_paid, 2);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('PATCH: disabling the folded base row sets its pref and the row reads disabled', async () => {
    const home = makeHome({ configYaml: ALIAS_CONFIG, catalog: aliasCatalogFixture() });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        const res = await fx.handle(
          req('PATCH', '/api/v1/settings/models', { auth, json: { model: { 'zclaude/glm-5.3': false } } })
        );
        const snap = snapshotOf(res);
        const zc = workerOf(snap, 'zclaude') as AliasWorker;
        const base = zc.models.find((m) => m.id === 'glm-5.3');
        assert.equal(base?.enabled, false, 'the folded row reads disabled');
        assert.equal(zc.models_enabled, 1, 'only glm-5.3-flash stays on');
        assert.deepEqual(
          JSON.parse(readFileSync(join(home, 'model-prefs.json'), 'utf8')),
          { cli: {}, model: { 'zclaude/glm-5.3': false } }
        );
        assert.deepEqual(base?.toggle_keys, ['zclaude/glm-5.3', 'zclaude/glm-5.3[1m]']);
      });
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// The availability-module read model (availability-unification wave, WP-E,
// 2026-11-14): the Models page reads pa's ONE display snapshot
// (`pa/dist/src/lib/worker-availability.js` `readAvailabilityDisplaySnapshot`)
// when the pa build is present, and today's direct-file readers remain the
// fail-open floor when it is absent or the snapshot faults. What is NEW for
// the operator: per-model bench rows (`<cli>::<model>` keys) become visible
// (D6), the opencode free-model health folds in through the module (D4), and
// every limited model row names its evidence source.
// ---------------------------------------------------------------------------

/** Field access beyond the committed snapshot types rides explicit casts at
 *  the seam (the catalog-era describe's precedent) — the red for a missing
 *  field is a RUN-level assert, never a build error. */
type BenchWorker = ReturnType<typeof workerOf> & {
  benches?: Array<{ model: string; until: string; classification: string | null; reason: string }>;
};
type BenchRow = SettingsModelRow & { limited_source?: 'rate-limit-bench' | 'opencode-health' | null };

/** A tiny CJS stub module the loader seam can be pointed at: the module loads,
 *  but its snapshot call faults — the direct-file floor must take over
 *  byte-identically (the other fail-open arm of the seam). */
function writeFaultModule(dir: string): string {
  const p = join(dir, 'fault-availability-module.cjs');
  writeFileSync(
    p,
    'module.exports = { readAvailabilityDisplaySnapshot() { throw new Error("store fault"); } };',
    'utf8'
  );
  return p;
}

describe('GET /api/v1/settings/models — availability-module read model (WP-E)', () => {
  const benchUntil = new Date(Date.now() + 2 * HOUR).toISOString();
  const workerUntil = new Date(Date.now() + 3 * HOUR).toISOString();

  function seededRateLimits(): Record<string, unknown> {
    return {
      // live worker-key cooldown (verdict-backed on the page)
      agy: {
        cooldown_until: workerUntil,
        last_event: new Date().toISOString(),
        reason: '[quota-exhausted] 5h window is spent',
        classification: 'quota-exhausted',
      },
      // live per-model bench key (D6 — never rendered before this wave)
      'agy::gemini-3.8-flash-medium': {
        cooldown_until: benchUntil,
        last_event: new Date().toISOString(),
        reason: 'weekly cap',
        classification: 'usage-limit-session',
      },
      // bench beats opencode health for the same model (dispatch-grade wins)
      'opencode::glm-5.3-flash-free': {
        cooldown_until: benchUntil,
        last_event: new Date().toISOString(),
        reason: 'bench cap',
        classification: 'usage-limit-session',
      },
      // expired worker key AND expired bench key: in NEITHER payload slot
      claude: {
        cooldown_until: new Date(Date.now() - HOUR).toISOString(),
        last_event: new Date(Date.now() - 2 * HOUR).toISOString(),
        reason: 'expired cooldown must not surface',
        classification: 'quota-exhausted',
      },
      'agy::gemini-3.8-flash-high': {
        cooldown_until: new Date(Date.now() - 30 * MIN).toISOString(),
        last_event: new Date(Date.now() - HOUR).toISOString(),
        reason: 'expired bench must not surface',
        classification: 'usage-limit-session',
      },
    };
  }

  it('module present: worker cooldown, per-model benches and limited_source all surface', async () => {
    const home = makeHome({ rateLimits: seededRateLimits() });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = await buildSettingsModelsSnapshot({ home });
        const agy = workerOf(snap, 'agy') as BenchWorker;

        // The worker cooldown rides the module row: same shape, verdict-backed
        // reason (the row's closed word, not the state file's free text).
        assert.ok(agy.cooldown, 'live worker cooldown surfaces');
        assert.equal(agy.cooldown?.until, workerUntil);
        assert.equal(agy.cooldown?.classification, 'quota-exhausted');
        assert.equal(agy.cooldown?.reason, 'cooldown');

        // D6: the bench key is visible, per worker, with its until.
        assert.deepEqual(agy.benches, [
          { model: 'gemini-3.8-flash-medium', until: benchUntil, classification: 'usage-limit-session', reason: 'bench' },
        ]);

        // The benched model row feeds from the bench (wins over any health).
        const benched = agy.models.find((m) => m.id === 'gemini-3.8-flash-medium') as BenchRow;
        assert.equal(benched.limited_until, benchUntil);
        assert.equal(benched.limited_source, 'rate-limit-bench');

        // A model with neither evidence reads null/null.
        const plain = agy.models.find((m) => m.id === 'gemini-3.8-flash-high') as BenchRow;
        assert.equal(plain.limited_until, null);
        assert.equal(plain.limited_source, null);

        // opencode health still feeds its model row (D4, through the module).
        const opencode = workerOf(snap, 'opencode') as BenchWorker;
        const healthRow = opencode.models.find((m) => m.id === 'glm-5.3-flash-free') as BenchRow;
        assert.equal(healthRow.limited_source, 'rate-limit-bench', 'the bench beats the health file for the same model');
        assert.equal(healthRow.limited_until, benchUntil);
        const healthOnly = opencode.models.find((m) => m.id === 'mimo-v2.6-flash-free') as BenchRow;
        assert.equal(healthOnly.limited_until, null, 'the default fixture nextOkAt for mimo is 0 (expired)');
        assert.equal(healthOnly.limited_source, null);

        // Expired worker key never surfaces.
        const claude = workerOf(snap, 'claude');
        assert.equal(claude.cooldown, null);
        assert.deepEqual((claude as BenchWorker).benches, [], 'a worker with no bench rows carries an empty list');

        // The health catalog still rides the folded read (catalog source).
        assert.equal(opencode.models.some((m) => m.sources.includes('catalog')), true);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('module present: an opencode-health-only limit names opencode-health as its source', async () => {
    const home = makeHome({
      rateLimits: {
        agy: seededRateLimits()['agy'] as Record<string, unknown>,
      },
      health: {
        models: {
          'opencode/glm-5.3-flash-free': { fails: 1, nextOkAt: Date.now() + 3 * HOUR },
        },
        catalog: ['opencode/glm-5.3-flash-free'],
      },
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = await buildSettingsModelsSnapshot({ home });
        const opencode = workerOf(snap, 'opencode') as BenchWorker;
        const row = opencode.models.find((m) => m.id === 'glm-5.3-flash-free') as BenchRow;
        assert.ok(row.limited_until, 'health-only limit still surfaces');
        assert.equal(row.limited_source, 'opencode-health');
        assert.deepEqual(opencode.benches, [], 'no bench rows exist in this fixture');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('module absent (loader seam aimed at a missing path): byte-identical legacy floor', async () => {
    const home = makeHome({ rateLimits: seededRateLimits() });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = await buildSettingsModelsSnapshot({
          home,
          availabilityModulePath: join(home, 'no-such-module.cjs'),
        });
        const agy = workerOf(snap, 'agy') as BenchWorker;

        // The direct-file reader's free-text reason, exactly as pre-wave.
        assert.ok(agy.cooldown);
        assert.equal(agy.cooldown?.until, workerUntil);
        assert.equal(agy.cooldown?.classification, 'quota-exhausted');
        assert.equal(agy.cooldown?.reason, '[quota-exhausted] 5h window is spent');

        // No bench rows — the legacy payload's new always-present field. The
        // bench-fed model row stays unattributed: the floor never reads bench
        // keys for model rows (readCooldownStates worker-id lookups only).
        assert.deepEqual(agy.benches, []);
        const benched = agy.models.find((m) => m.id === 'gemini-3.8-flash-medium') as BenchRow;
        assert.equal(benched.limited_source, null);
        const opencode = workerOf(snap, 'opencode') as BenchWorker;
        const healthRow = opencode.models.find((m) => m.id === 'glm-5.3-flash-free') as BenchRow;
        assert.ok(healthRow.limited_until, 'the direct-file health reader still feeds limited_until');
        assert.equal(healthRow.limited_source, 'opencode-health', 'the floor health evidence is attributed honestly');
        assert.deepEqual(opencode.benches, []);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('snapshot fault (stub module throws): byte-identical legacy floor', async () => {
    const home = makeHome({ rateLimits: seededRateLimits() });
    const faultPath = writeFaultModule(home);
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = await buildSettingsModelsSnapshot({ home, availabilityModulePath: faultPath });
        const agy = workerOf(snap, 'agy') as BenchWorker;
        assert.equal(agy.cooldown?.reason, '[quota-exhausted] 5h window is spent', 'free-text reason = the floor ran');
        assert.deepEqual(agy.benches, []);
        assert.equal(
          (agy.models.find((m) => m.id === 'gemini-3.8-flash-medium') as BenchRow).limited_source,
          null
        );
      });
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Devin parity (2026-11-15): usage, free/paid tiers, per-model-effort prices.
// The Models page showed devin with no usage block (it had no quota source),
// and per-variant prices never reached the page. End to end: pa's REAL
// `devin models list --format json` parser writes the catalog, pa's REAL
// devin usage parser reads the recorded capture
// (an inline reconstruction of the status-line capture) into the quota-state file, and
// the page is read through the router.
// ---------------------------------------------------------------------------

const paRequire = createRequire(import.meta.url);
// dist/tests → repo root is four levels up.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
interface PaDevinMods {
  parseDevinModelsJson(stdout: string): { live: string[]; aliases: string[]; details: Record<string, unknown>; aliasTargets: Record<string, string[]> } | null;
  parseDevinUsage(stdout: string, nowMs: number): Record<string, unknown> & { windows: Array<Record<string, unknown>> };
}
function paDevin(): PaDevinMods {
  const catalog = paRequire(join(REPO_ROOT, 'pa/dist/src/lib/maintenance/jobs/cli-model-catalog.js')) as PaDevinMods;
  const quota = paRequire(join(REPO_ROOT, 'pa/dist/src/lib/model-router/quota-sources.js')) as PaDevinMods;
  return { parseDevinModelsJson: catalog.parseDevinModelsJson, parseDevinUsage: quota.parseDevinUsage };
}

/** `devin models list --format json` shape (pa RC1 fixture; U+00B7 separators). */
const DEVIN_MODELS_JSON = JSON.stringify({
  families: [
    {
      family_label: 'SWE-2', family_uid: 'swe-2', slug: 'swe-2', aliases: ['swe'],
      variants: [
        { model_uid: 'swe-2-high', label: 'SWE-2 High', cost_tier: 'Free' },
        { model_uid: 'swe-2-medium', label: 'SWE-2 Medium', cost_tier: 'Free' },
        { model_uid: 'swe-2-medium-lightning', label: 'SWE-2 Medium Lightning', cost_tier: 'High cost',
          cost_summary: '$1 / 1M Input · $0.1 / 1M Cached input · $5 / 1M Output' },
      ],
    },
    {
      family_label: 'Claude Fable 5.1', family_uid: 'claude-fable-5.1', slug: 'claude-fable-5.1', aliases: ['fable'],
      variants: [
        { model_uid: 'claude-fable-5-1-medium', label: 'Claude Fable 5.1 Medium', cost_tier: 'High cost',
          cost_summary: '$6 / 1M Input · $0.6 / 1M Cached input · $30 / 1M Output' },
        { model_uid: 'claude-fable-5-1-high', label: 'Claude Fable 5.1 High', cost_tier: 'High cost',
          cost_summary: '$10 / 1M Input · $0.25 / 1M Cached input · $50 / 1M Output' },
      ],
    },
    {
      family_label: 'Mystery', family_uid: 'mystery', slug: 'mystery', aliases: [],
      variants: [{ model_uid: 'mystery', label: 'Mystery', cost_tier: 'Medium cost', cost_summary: 'pricing unavailable' }],
    },
  ],
});

const DEVIN_CONFIG = `workers:
  - name: devin
    command: devin
    priority: 5
    args:
      - -p
`;

function devinCatalog(): Record<string, unknown> {
  const parsed = paDevin().parseDevinModelsJson(DEVIN_MODELS_JSON);
  assert.ok(parsed, "pa's devin JSON parser read the fixture");
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    workers: {
      devin: {
        live: parsed.live,
        source: 'live probe: devin models list --format json',
        probed: true,
        aliases: parsed.aliases,
        aliasTargets: parsed.aliasTargets,
        details: parsed.details,
      },
    },
    deprecated: {},
  };
}

/** The devin quota-state file pa's parser writes for `stdout` right now. */
function devinQuotaFile(stdout: string): Record<string, unknown> {
  return { ...paDevin().parseDevinUsage(stdout, Date.now()), worker: 'devin' };
}

// Built inline (no checked-in capture file): the reconstructed status-line capture pa's parser binds.
const RECORDED_DEVIN_USAGE = [
  '# reconstructed capture of the Devin CLI session-start status line (v3000.11.228)',
  'Pro · 91% remaining (resets in 15h 57m)',
  'model: Example Model High',
  'version: v3000.11.228',
  '',
].join('\n');

describe('GET /api/v1/settings/models — devin usage, tiers and per-effort prices (2026-11-15)', () => {
  it('the recorded devin status line shows as a usage window scoped to paid models', async () => {
    const home = makeHome({
      configYaml: DEVIN_CONFIG,
      catalog: devinCatalog(),
      quota: { devin: devinQuotaFile(RECORDED_DEVIN_USAGE) },
    });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const devin = workerOf(snap, 'devin');
        assert.equal(devin.quota.available, true, 'devin now reports usage like the other assistants');
        assert.equal(devin.quota.stale, false);
        assert.equal(devin.quota.source, 'provider-api');
        assert.equal(devin.quota.windows.length, 1);
        const w = devin.quota.windows[0];
        assert.equal(w.label, 'Pro');
        assert.equal(w.used_pct, 9, '91% remaining reads as 9% used');
        assert.equal(w.scope, 'paid');
        assert.ok(w.resets_at !== null && Date.parse(w.resets_at) > Date.now());
        assert.equal(devin.status.kind, 'ready');
        assert.equal(devin.status.detail, null);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('free and paid variants are told apart; each row carries its OWN stated rate and tier', async () => {
    const home = makeHome({ configYaml: DEVIN_CONFIG, catalog: devinCatalog(), quota: null });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const devin = workerOf(snap, 'devin');
        const row = (id: string): SettingsModelRow => {
          const found = devin.models.find((m) => m.id === id);
          assert.ok(found, `${id} row missing`);
          return found;
        };
        assert.deepEqual(
          devin.models.map((m) => m.id).sort(),
          ['claude-fable-5-1-high', 'claude-fable-5-1-medium', 'mystery', 'swe-2-high', 'swe-2-medium', 'swe-2-medium-lightning'],
          'family slugs and alias words are not rows',
        );
        assert.equal(devin.models_free, 2);
        assert.equal(devin.models_paid, 4);
        assert.equal(row('swe-2-high').free, true);
        assert.deepEqual(row('swe-2-high').price, { input: 0, output: 0, cache_read: 0 });
        assert.equal(row('swe-2-high').cost_tier, 'Free');
        assert.deepEqual(row('swe-2-medium-lightning').price, { input: 1, output: 5, cache_read: 0.1 });
        assert.deepEqual(row('claude-fable-5-1-medium').price, { input: 6, output: 30, cache_read: 0.6 });
        assert.deepEqual(row('claude-fable-5-1-high').price, { input: 10, output: 50, cache_read: 0.25 });
        // An unparseable paid cost_summary: the tier word survives, no rate is invented.
        assert.equal(row('mystery').price, undefined);
        assert.equal(row('mystery').cost_tier, 'Medium cost');
        assert.equal(row('mystery').free, false);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('a spent paid-only allowance keeps devin Ready while a free model is on — and Out of quota once none is', async () => {
    const spent = devinQuotaFile('Pro · 0% remaining (resets in 5h 10m)\n');
    const freeOn = makeHome({ configYaml: DEVIN_CONFIG, catalog: devinCatalog(), quota: { devin: spent } });
    const fx1 = makeFixture(freeOn);
    try {
      await withHome(freeOn, async () => {
        const snap = snapshotOf(await fx1.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx1) })));
        const devin = workerOf(snap, 'devin');
        assert.equal(devin.quota.windows[0].used_pct, 100);
        assert.equal(devin.status.kind, 'ready', 'free models still answer while the paid allowance is spent');
        assert.equal(devin.status.detail, null, 'no detail line — the full bar and its reset time say it');
      });
    } finally {
      fx1.cleanup();
    }

    const freeOff = makeHome({
      configYaml: DEVIN_CONFIG,
      catalog: devinCatalog(),
      quota: { devin: spent },
      prefs: JSON.stringify({ cli: {}, model: { 'devin/swe-2-high': false, 'devin/swe-2-medium': false } }),
    });
    const fx2 = makeFixture(freeOff);
    try {
      await withHome(freeOff, async () => {
        const snap = snapshotOf(await fx2.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx2) })));
        const devin = workerOf(snap, 'devin');
        assert.equal(devin.status.kind, 'out-of-quota', 'with every free model off, nothing is left to run');
        assert.equal(devin.status.label, 'Out of quota');
      });
    } finally {
      fx2.cleanup();
    }
  });

  it('an unscoped spent window still reads Out of quota even with free models on (other assistants unchanged)', async () => {
    const unscoped = devinQuotaFile('Pro · 0% remaining (resets in 5h 10m)\n');
    (unscoped.windows as Array<Record<string, unknown>>).forEach((w) => { delete w.scope; });
    const home = makeHome({ configYaml: DEVIN_CONFIG, catalog: devinCatalog(), quota: { devin: unscoped } });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const snap = snapshotOf(await fx.handle(req('GET', '/api/v1/settings/models', { auth: authToken(fx) })));
        const devin = workerOf(snap, 'devin');
        assert.equal(devin.quota.windows[0].scope, null);
        assert.equal(devin.status.kind, 'out-of-quota');
      });
    } finally {
      fx.cleanup();
    }
  });
});
