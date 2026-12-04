/**
 * The no-auto-helper save guard (2026-11-29 incident): switches copied between
 * machines left NO helper that could be picked automatically (Codex out of
 * quota, OpenCode with every model limited, zclaude manual-only) and every
 * Inbox task parked ~10 h — with nothing warning before the save.
 *
 * End-to-end through the real router (settings-models-api.test.ts fixture
 * pattern): a seeded PA_HOME mirrors that incident roster — claude ready,
 * codex with a spent weekly quota window resetting in ~22 days, opencode with
 * every model limited, zclaude manual_only — and HTTP-shaped PATCH requests
 * exercise the guard, its confirm escape and its dry run.
 *
 * What must hold, in the operator's terms:
 *  - a save that would take the machine's LAST auto-pickable helper away is
 *    refused with 409 `no_auto_helper` + one plain-sentence warning, and the
 *    prefs file is untouched until the body confirms;
 *  - `confirm_no_auto_helper: true` saves; `dry_run: true` answers the same
 *    check and never writes;
 *  - a change that leaves SOMETHING auto-pickable is never refused, and a
 *    machine that is already fully blocked can always be edited (switching
 *    Claude back ON is never refused).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiResponse, type RouteDeps } from '../routes.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';
import type { VoiceInboxConfig } from '../config.js';
import { autoPickableHelpers, buildSettingsModelsSnapshot } from '../settings-models.js';
import type { AutoHelperCheck, SettingsModelsSnapshot } from '../settings-models.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-settings-models-no-auto';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  cleanup: () => void;
}

/** The incident roster: claude (ready) / codex (weekly quota spent) /
 *  opencode (every model limited) / zclaude (manual-only). */
const CONFIG_YAML = `workers:
  - name: claude
    command: claude.exe
    priority: 4
    args:
      - -p
      - --model
      - sonnet
  - name: codex
    command: codex.cmd
    priority: 6
    args:
      - -p
  - name: opencode
    command: node
    priority: 8
    args:
      - run
  - name: zclaude
    command: zclaude.cmd
    priority: 2
    manual_only: true
    args:
      - -p
      - --model
      - glm-5.3
`;

interface HomeOptions {
  configYaml?: string;
  /** codex's weekly window usage: 100 = spent (the incident), less = fine. */
  codexWeeklyUsedPct?: number;
  /** Seed `claude: false` in model-prefs.json before the test runs. */
  claudeOff?: boolean;
}

function makeHome(opts: HomeOptions = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'vi-settings-no-auto-'));
  writeFileSync(join(dir, 'config.yaml'), opts.configYaml ?? CONFIG_YAML, 'utf8');

  if ((opts.codexWeeklyUsedPct ?? 100) > 0) {
    mkdirSync(join(dir, 'quota-state'), { recursive: true });
    writeFileSync(
      join(dir, 'quota-state', 'codex.json'),
      JSON.stringify({
        schemaVersion: 1,
        worker: 'codex',
        at: new Date(Date.now() - 10 * MIN).toISOString(),
        source: 'provider-api',
        windows: [
          {
            minutes: 7 * 24 * 60,
            label: '7d',
            usedPct: opts.codexWeeklyUsedPct ?? 100,
            resetsAt: new Date(Date.now() + 22 * DAY).toISOString(),
          },
        ],
        confidence: 'measured',
      }),
      'utf8',
    );
  }

  // opencode: both free models limited (the health file the page reads).
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'opencode-model-health.json'),
    JSON.stringify({
      models: {
        'opencode/mimo-v2.6-flash-free': { fails: 1, nextOkAt: Date.now() + 3 * 60 * MIN },
        'opencode/glm-5.3-flash-free': { fails: 1, nextOkAt: Date.now() + 5 * 60 * MIN },
      },
      catalog: ['opencode/mimo-v2.6-flash-free', 'opencode/glm-5.3-flash-free'],
    }),
    'utf8',
  );

  if (opts.claudeOff) {
    writeFileSync(
      join(dir, 'model-prefs.json'),
      JSON.stringify({ cli: { claude: false }, model: {} }, null, 2) + '\n',
      'utf8',
    );
  }
  return dir;
}

function makeFixture(home: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-settings-no-auto-db-'));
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
  opts: { auth?: string; json?: unknown } = {},
): Parameters<ReturnType<typeof createRouter>>[0] {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  let body = Buffer.alloc(0);
  if (opts.json !== undefined) {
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

type PatchBody = Record<string, unknown>;

async function patch(fx: Fixture, auth: string, body: PatchBody): Promise<ApiResponse> {
  return fx.handle(req('PATCH', '/api/v1/settings/models', { auth, json: body }));
}

/** The blocked/manual-only side of the incident check — the same in `before`
 *  and `after` (only claude's membership in `auto` differs). */
function assertIncidentBlocked(check: AutoHelperCheck): void {
  assert.deepEqual(check.manualOnly, ['zclaude']);
  assert.deepEqual(
    check.blocked.map((b) => b.id),
    ['codex', 'opencode'],
  );
  assert.match(check.blocked[0].reason, /^weekly limit until \d{1,2} [A-Z][a-z]{2}$/);
  assert.equal(check.blocked[1].reason, 'no switched-on model is available');
}

/** The incident check, asserted once (case f, all-on prefs): claude auto;
 *  zclaude hand-only; codex and opencode blocked with their own plain reasons. */
function assertIncidentCheck(check: AutoHelperCheck): void {
  assert.deepEqual(check.auto, ['claude']);
  assertIncidentBlocked(check);
}

/** The AFTER check the guard answers with on the incident machine: claude is
 *  switched off (disabled workers appear nowhere), so `auto` is empty. */
function assertAfterCheckEmpty(check: AutoHelperCheck): void {
  assert.deepEqual(check.auto, []);
  assertIncidentBlocked(check);
}

describe('PATCH /api/v1/settings/models — the no-auto-helper save guard', () => {
  it('a. refusing the last auto-pickable helper answers 409 and writes nothing', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const res = await patch(fx, authToken(fx), { cli: { claude: false } });
        assert.equal(res.status, 409, `expected 409, got ${res.status}: ${JSON.stringify(res.body)}`);
        const body = res.body as {
          ok: false;
          error: string;
          warning: string;
          check: AutoHelperCheck;
        };
        assert.equal(body.ok, false);
        assert.equal(body.error, 'no_auto_helper');
        assertAfterCheckEmpty(body.check);

        // One plain-sentence block: the consequence, the hand-only helper by
        // name, each blocked helper with its reason, and the way out.
        const warning = body.warning;
        assert.ok(warning.startsWith('After this change no helper on this computer can take tasks on its own'), warning);
        assert.ok(warning.includes('Still usable only when you pick them by hand: zclaude.'), warning);
        assert.ok(warning.includes('Unavailable: codex ('), warning);
        assert.match(warning, /codex \(weekly limit until \d{1,2} [A-Z][a-z]{2}\)/, warning);
        assert.ok(warning.includes('opencode (no switched-on model is available)'), warning);
        assert.ok(warning.endsWith('Keep at least one helper on, or save anyway.'), warning);

        // Nothing was written.
        assert.equal(existsSync(join(home, 'model-prefs.json')), false, 'a refused save must not write');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('b. confirm_no_auto_helper saves the refused change', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const res = await patch(fx, authToken(fx), {
          cli: { claude: false },
          confirm_no_auto_helper: true,
        });
        assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.deepEqual(JSON.parse(readFileSync(join(home, 'model-prefs.json'), 'utf8')), {
          cli: { claude: false },
          model: {},
        });
        const snap = res.body as SettingsModelsSnapshot & { ok: boolean; changed: string[] };
        assert.equal(snap.ok, true);
        assert.deepEqual(snap.changed, ['cli:claude']);
        assert.equal(snap.workers.find((w) => w.id === 'claude')?.enabled, false);
      });
    } finally {
      fx.cleanup();
    }
  });

  it('c. dry_run answers the same check at 200 and never writes', async () => {
    const home = makeHome();
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const res = await patch(fx, authToken(fx), { cli: { claude: false }, dry_run: true });
        assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        const body = res.body as { ok: true; dry_run: true; warning: string; check: AutoHelperCheck };
        assert.equal(body.ok, true);
        assert.equal(body.dry_run, true);
        assertAfterCheckEmpty(body.check);
        // The warning rides the dry run too — this is the discriminating
        // assertion for the can-fail proof (a guard that never fires leaves
        // warning null even though check.auto is still []).
        assert.ok(typeof body.warning === 'string' && body.warning.startsWith('After this change no helper'), String(body.warning));
        assert.equal(existsSync(join(home, 'model-prefs.json')), false, 'a dry run must not write');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('d. a save that leaves something auto-pickable is never refused', async () => {
    // Same machine with codex's weekly quota NOT spent: codex stays auto.
    const home = makeHome({ codexWeeklyUsedPct: 40 });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const res = await patch(fx, authToken(fx), { cli: { claude: false } });
        assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.deepEqual(JSON.parse(readFileSync(join(home, 'model-prefs.json'), 'utf8')), {
          cli: { claude: false },
          model: {},
        });
        const snap = res.body as SettingsModelsSnapshot & { ok: boolean };
        const check = autoPickableHelpers(snap);
        assert.deepEqual(check.auto, ['codex'], 'codex is still auto-pickable after claude goes off');
      });
    } finally {
      fx.cleanup();
    }
  });

  it('e. an already-blocked machine can still be edited (switching claude back ON)', async () => {
    const home = makeHome({ claudeOff: true });
    const fx = makeFixture(home);
    try {
      await withHome(home, async () => {
        const auth = authToken(fx);
        // The machine starts fully blocked: no confirm, no refusal.
        const res = await patch(fx, auth, { cli: { claude: true } });
        assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.deepEqual(JSON.parse(readFileSync(join(home, 'model-prefs.json'), 'utf8')), {
          cli: { claude: true },
          model: {},
        });
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe('autoPickableHelpers — the incident roster, read off a built snapshot', () => {
  it('f. one compact read: auto [claude], manual-only [zclaude], codex + opencode blocked', async () => {
    const home = makeHome();
    try {
      const snap = await buildSettingsModelsSnapshot({ home });
      assertIncidentCheck(autoPickableHelpers(snap));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
