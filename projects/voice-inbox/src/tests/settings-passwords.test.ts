/**
 * Settings → Passwords (2026-11-09, voice task vi-23f40422fb8b).
 *
 * Operator rule under test: passwords are never shown in chat; the Passwords
 * page is the only place to see them. Two halves, joined end to end:
 *
 *  - the real router (GET list, POST reveal) over a stubbed vault CLI
 *    (`VOICE_INBOX_VAULT_CMD` -> a tiny node script; the real vault is never
 *    called and no real secret appears anywhere in this file);
 *  - the real public/app.js Passwords pane (sliced out of the source, run in a
 *    fake DOM) whose `api` calls go straight into that router, so the card
 *    renders REAL server output, not a hand-built fixture.
 */

import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { createRouter, type ApiResponse, type RouteDeps } from '../routes.js';
import { sendJsonPayload } from '../server.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';
import type { VoiceInboxConfig } from '../config.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-settings-passwords';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

// Obviously fake values — the stub is the only source of "secrets" here.
const STUB_PASSWORD = 'stub-pw-0001-not-a-real-secret';
const STUB_FIELD_VALUE = 'stub-field-0002-not-real';
const STUB_PASSWORD_3 = 'stub-pw-0003-placeholder';

// ---------------------------------------------------------------------------
// Stub vault CLI
// ---------------------------------------------------------------------------

const STUB_SOURCE = `
const args = process.argv.slice(2);
const entries = {
  'acme-portal': { username: 'op@example.test', note: 'Main login. Second sentence is hidden.', updated_at: '2026-11-01T10:00:00Z', password: ${JSON.stringify(STUB_PASSWORD)}, fields: { security_answer: ${JSON.stringify(STUB_FIELD_VALUE)} } },
  'bank.demo': { username: 'demo-user', note: '', updated_at: '2026-10-15T08:30:00Z', password: ${JSON.stringify(STUB_PASSWORD_3)}, fields: {} },
};
if (args[0] === 'list') {
  // A bait "password" key: the server must strip it even if the CLI ever sent one.
  const out = Object.entries(entries).map(([service, e]) => ({
    service, username: e.username, note: e.note, updated_at: e.updated_at,
    fields: Object.keys(e.fields), password: e.password,
  }));
  console.log(JSON.stringify(out));
} else if (args[0] === 'get' && args[1] === '--service') {
  const e = entries[args[2]];
  if (!e) { console.log(JSON.stringify({ ok: false, error: 'not_found', service: args[2] })); process.exit(1); }
  console.log(JSON.stringify({ ok: true, service: args[2], ...e }));
} else { process.exit(2); }
`;

// ---------------------------------------------------------------------------
// Router fixture
// ---------------------------------------------------------------------------

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  auditPath: string;
  auth: string;
  cleanup: () => void;
}

let stubDir = '';
let prevVaultCmd: string | undefined;

before(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'vi-passwords-stub-'));
  const stubPath = join(stubDir, 'stub.mjs');
  writeFileSync(stubPath, STUB_SOURCE, 'utf8');
  prevVaultCmd = process.env.VOICE_INBOX_VAULT_CMD;
  process.env.VOICE_INBOX_VAULT_CMD = JSON.stringify([process.execPath, stubPath]);
});

after(() => {
  if (prevVaultCmd === undefined) delete process.env.VOICE_INBOX_VAULT_CMD;
  else process.env.VOICE_INBOX_VAULT_CMD = prevVaultCmd;
  rmSync(stubDir, { recursive: true, force: true });
});

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-settings-passwords-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  const auditPath = join(dir, 'logs', 'command-audit.jsonl');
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
    commandAuditPath: auditPath,
  };
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    db,
    handle: createRouter(deps),
    auditPath,
    auth: `Bearer ${token}`,
    cleanup: () => {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function req(method: string, path: string, auth?: string): Parameters<ReturnType<typeof createRouter>>[0] {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (auth) headers['authorization'] = auth;
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

describe('Settings → Passwords API', () => {
  it('GET lists both stubbed services and never carries a password key', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(req('GET', '/api/v1/settings/passwords', fx.auth));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; entries: Array<Record<string, unknown>> };
      assert.equal(body.ok, true);
      assert.deepEqual(body.entries.map((e) => e['service']), ['acme-portal', 'bank.demo']);
      assert.deepEqual(body.entries[0], {
        service: 'acme-portal',
        username: 'op@example.test',
        note: 'Main login. Second sentence is hidden.',
        updated_at: '2026-11-01T10:00:00Z',
        fields: ['security_answer'],
      });
      const raw = JSON.stringify(res.body);
      assert.ok(!/"password"/.test(raw), 'no password key anywhere in the list body');
      assert.ok(!raw.includes(STUB_PASSWORD) && !raw.includes(STUB_FIELD_VALUE), 'no secret value in the list body');
      // The reply takes the plain JSON path in server.ts (no file/html/buffer).
      const r = res as ApiResponse;
      assert.equal(r.file, undefined);
      assert.equal(r.html, undefined);
      assert.equal(r.buffer, undefined);
    } finally {
      fx.cleanup();
    }
  });

  it('every JSON API reply leaves the transport with Cache-Control: no-store', () => {
    // sendJsonPayload is the one writer for list + reveal bodies (server.ts).
    const seen: { status?: number; headers?: Record<string, string> } = {};
    const fakeRes = {
      writeHead(status: number, headers: Record<string, string>) { seen.status = status; seen.headers = headers; },
      end() { /* body ignored */ },
    } as unknown as ServerResponse;
    sendJsonPayload(fakeRes, 200, '{"ok":true}');
    assert.equal(seen.headers?.['cache-control'], 'no-store');
  });

  it('reveal returns the stubbed password and fields', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(req('POST', '/api/v1/settings/passwords/acme-portal/reveal', fx.auth));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        ok: true,
        service: 'acme-portal',
        password: STUB_PASSWORD,
        fields: { security_answer: STUB_FIELD_VALUE },
      });
    } finally {
      fx.cleanup();
    }
  });

  it('unknown service is 404 not found', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(req('POST', '/api/v1/settings/passwords/nope/reveal', fx.auth));
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'not found' });
      assert.equal(existsSync(fx.auditPath), false, 'a failed reveal writes no audit line');
    } finally {
      fx.cleanup();
    }
  });

  it('a malformed service name is 400 invalid service', async () => {
    const fx = makeFixture();
    try {
      for (const bad of ['..%2Fx', 'a;b', 'a%20b', '%E0%A4%A']) {
        const res = await fx.handle(req('POST', `/api/v1/settings/passwords/${bad}/reveal`, fx.auth));
        assert.equal(res.status, 400, bad);
        assert.deepEqual(res.body, { ok: false, error: 'invalid service' }, bad);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('no Bearer is 401 on both routes', async () => {
    const fx = makeFixture();
    try {
      const list = await fx.handle(req('GET', '/api/v1/settings/passwords'));
      assert.equal(list.status, 401);
      const rev = await fx.handle(req('POST', '/api/v1/settings/passwords/acme-portal/reveal'));
      assert.equal(rev.status, 401);
      assert.ok(!JSON.stringify(rev.body).includes(STUB_PASSWORD));
    } finally {
      fx.cleanup();
    }
  });

  it('reveal writes one audit line with the service and NOT the value', async () => {
    const fx = makeFixture();
    try {
      await fx.handle(req('POST', '/api/v1/settings/passwords/acme-portal/reveal', fx.auth));
      const raw = readFileSync(fx.auditPath, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      assert.equal(lines.length, 1);
      const line = JSON.parse(lines[0]) as Record<string, unknown>;
      assert.equal(line['kind'], 'password.reveal');
      assert.equal(line['service'], 'acme-portal');
      assert.equal(typeof line['at'], 'string');
      assert.deepEqual(Object.keys(line).sort(), ['at', 'kind', 'service']);
      assert.ok(!raw.includes(STUB_PASSWORD) && !raw.includes(STUB_FIELD_VALUE), 'audit must not hold a value');
    } finally {
      fx.cleanup();
    }
  });

  it('a broken vault CLI is 500 passwords unavailable', async () => {
    const fx = makeFixture();
    const prev = process.env.VOICE_INBOX_VAULT_CMD;
    process.env.VOICE_INBOX_VAULT_CMD = JSON.stringify([process.execPath, join(stubDir, 'missing.mjs')]);
    try {
      const list = await fx.handle(req('GET', '/api/v1/settings/passwords', fx.auth));
      assert.equal(list.status, 500);
      assert.deepEqual(list.body, { ok: false, error: 'passwords unavailable' });
      const rev = await fx.handle(req('POST', '/api/v1/settings/passwords/acme-portal/reveal', fx.auth));
      assert.equal(rev.status, 500);
    } finally {
      process.env.VOICE_INBOX_VAULT_CMD = prev;
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// UI: the real pane from public/app.js over the real router
// ---------------------------------------------------------------------------

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  kids: unknown[];
  hidden: boolean;
  replaceChildren: (...kids: unknown[]) => void;
}

function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const el: FakeEl = {
    tag,
    attrs: { ...(attrs ?? {}) }, // raw: onclick stays a function
    kids: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    hidden: false,
    replaceChildren(...kids: unknown[]) {
      el.kids = kids.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
    },
  };
  return el;
}

function isEl(x: unknown): x is FakeEl {
  return !!x && typeof x === 'object' && typeof (x as FakeEl).tag === 'string';
}
function walk(el: FakeEl): FakeEl[] {
  const out: FakeEl[] = [el];
  for (const c of el.kids) if (isEl(c)) out.push(...walk(c));
  return out;
}
function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (isEl(node)) return node.kids.map(textOf).join('|');
  return '';
}
function byClass(root: FakeEl, cls: string): FakeEl[] {
  return walk(root).filter((e) => String(e.attrs['class'] ?? '').split(' ').includes(cls));
}
function buttonNamed(root: FakeEl, label: string): FakeEl {
  const b = walk(root).find((e) => e.tag === 'button' && textOf(e) === label);
  assert.ok(b, `button "${label}" not found`);
  return b;
}
async function click(el: FakeEl): Promise<void> {
  const fn = el.attrs['onclick'];
  assert.equal(typeof fn, 'function');
  await (fn as () => unknown)();
}
const flush = () => new Promise<void>((r) => setImmediate(r));
/** The pane loads through a real child process: poll until it stops saying Loading. */
async function loaded(pane: FakeEl): Promise<void> {
  for (let i = 0; i < 200 && textOf(pane) === 'Loading…'; i++) await new Promise<void>((r) => setTimeout(r, 25));
  await flush();
}

function appSrc(): string {
  return readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
}
function sliceBetween(src: string, start: string, end: string): string {
  const s = src.indexOf(start);
  assert.ok(s !== -1, `anchor not found: ${start}`);
  const e = src.indexOf(end, s);
  assert.ok(e !== -1, `anchor not found: ${end}`);
  return src.slice(s, e);
}

interface PwApi {
  settingsPasswordsPane: () => FakeEl;
  passwordsHideAll: () => void;
}

function loadPane(fx: Fixture, notices: string[], failList = false): PwApi {
  const slice = sliceBetween(appSrc(), '// Settings → Passwords (2026-11-09)', '// Desktop master-detail split');
  const factory = new Function(
    'h', 'api', 'showNotice', 'emptyBlock',
    `${slice}\n; return { settingsPasswordsPane, passwordsHideAll };`
  );
  const realApi = async (path: string, opts: { method?: string } = {}): Promise<unknown> => {
    if (failList) throw new Error('down');
    const res = await fx.handle(req(opts.method ?? 'GET', '/api/v1' + path, fx.auth));
    if (res.status !== 200) throw new Error('status ' + res.status);
    return res.body;
  };
  // document has no addEventListener here -> the visibility hook is skipped by its own guard.
  (globalThis as unknown as { document: unknown }).document = {};
  return factory(
    makeEl,
    realApi,
    (m: unknown) => { notices.push(String(m)); },
    (title: string, hint: string) => makeEl('div', { class: 'empty' }, title, hint)
  ) as PwApi;
}

describe('Settings → Passwords UI', () => {
  it('the settings rail lists Passwords as a built section after Models', () => {
    const src = appSrc();
    const consts = sliceBetween(src, 'const SETTINGS_SECTIONS = [', 'function settingsSectionName(');
    const railFn = sliceBetween(src, 'function settingsRail(section) {', '/** The count label shown next to Models');
    const countFn = sliceBetween(src, 'function settingsCountLabel() {', 'function settingsCliEnabled(c) {');
    const factory = new Function(
      'state', 'h', 'isSplitViewport', 'settingsShell', 'settingsPaneContent', 'settingsCliEnabled',
      `${consts}\n${railFn}\n${countFn}\n; return { SETTINGS_SECTIONS, SETTINGS_BUILT, settingsRail };`
    );
    (globalThis as unknown as { document: unknown }).document = { querySelector: () => null };
    const api = factory(
      { settingsModels: null }, makeEl, () => false, () => {}, () => {}, () => true
    ) as { SETTINGS_SECTIONS: Array<{ id: string; name: string }>; SETTINGS_BUILT: string[]; settingsRail: (s: string) => FakeEl };
    assert.deepEqual(api.SETTINGS_SECTIONS.slice(0, 2).map((s) => s.id), ['models', 'passwords']);
    assert.ok(api.SETTINGS_BUILT.includes('passwords'));
    const rail = api.settingsRail('models');
    const names = byClass(rail, 'settings-rail-name').map(textOf);
    assert.ok(names.includes('Passwords'), `rail names: ${names.join(',')}`);
    const later = textOf(byClass(rail, 'settings-rail-later')[0]);
    assert.ok(!later.includes('Passwords'), 'Passwords is not parked under Coming later');
  });

  it('renders one card per real entry; Show fills the value; it is gone after 30 s', async () => {
    const fx = makeFixture();
    const notices: string[] = [];
    try {
      const pw = loadPane(fx, notices);
      const pane = pw.settingsPasswordsPane();
      await loaded(pane);
      const cards = byClass(pane, 'pw-card');
      assert.equal(cards.length, 2);
      const first = textOf(cards[0]);
      assert.match(first, /acme-portal/);
      assert.match(first, /op@example\.test/);
      assert.match(first, /Main login\./);
      assert.doesNotMatch(first, /Second sentence/, 'only the note\'s first sentence');
      assert.match(first, /Updated /);
      assert.ok(!first.includes(STUB_PASSWORD), 'no value before Show');

      mock.timers.enable({ apis: ['setTimeout'] });
      try {
        await click(buttonNamed(cards[0], 'Show'));
        await flush();
        const shown = textOf(cards[0]);
        assert.ok(shown.includes(STUB_PASSWORD), 'Show fills the password');
        assert.ok(shown.includes('Security answer') && shown.includes(STUB_FIELD_VALUE), 'fields render as label/value rows');
        assert.ok(!shown.includes('security_answer'), 'field names read as plain words, not raw keys');
        buttonNamed(cards[0], 'Copy');
        buttonNamed(cards[0], 'Hide');
        assert.ok(!textOf(cards[1]).includes('stub-pw-0003'), 'other cards stay hidden');

        mock.timers.tick(30_000);
        const after30 = textOf(cards[0]);
        assert.ok(!after30.includes(STUB_PASSWORD), 'value is out of the DOM after 30 s');
        assert.ok(!after30.includes(STUB_FIELD_VALUE));
      } finally {
        mock.timers.reset();
      }
    } finally {
      fx.cleanup();
    }
  });

  it('Hide and a section change both remove the value', async () => {
    const fx = makeFixture();
    try {
      const pw = loadPane(fx, []);
      const pane = pw.settingsPasswordsPane();
      await loaded(pane);
      const [a, b] = byClass(pane, 'pw-card');
      mock.timers.enable({ apis: ['setTimeout'] });
      try {
        await click(buttonNamed(a, 'Show'));
        await flush();
        await click(buttonNamed(a, 'Hide'));
        assert.ok(!textOf(a).includes(STUB_PASSWORD), 'Hide removes the value');

        await click(buttonNamed(b, 'Show'));
        await flush();
        assert.ok(textOf(b).includes('stub-pw-0003-placeholder'));
        pw.passwordsHideAll();
        assert.ok(!textOf(b).includes('stub-pw-0003-placeholder'), 'leaving the section removes the value');
      } finally {
        mock.timers.reset();
      }
    } finally {
      fx.cleanup();
    }
  });

  it('a failed load says so plainly and offers Try again', async () => {
    const fx = makeFixture();
    try {
      const pw = loadPane(fx, [], true);
      const pane = pw.settingsPasswordsPane();
      await loaded(pane);
      const text = textOf(pane);
      assert.match(text, /Couldn't load your passwords\. Try again\./);
      buttonNamed(pane, 'Try again');
    } finally {
      fx.cleanup();
    }
  });

  it('an empty vault shows the empty block', async () => {
    const fx = makeFixture();
    const prev = process.env.VOICE_INBOX_VAULT_CMD;
    const emptyStub = join(stubDir, 'empty.mjs');
    writeFileSync(emptyStub, "console.log('[]');", 'utf8');
    process.env.VOICE_INBOX_VAULT_CMD = JSON.stringify([process.execPath, emptyStub]);
    try {
      const pw = loadPane(fx, []);
      const pane = pw.settingsPasswordsPane();
      await loaded(pane);
      const text = textOf(pane);
      assert.match(text, /No saved passwords/);
      assert.match(text, /Passwords the assistant saves for you will appear here\./);
    } finally {
      process.env.VOICE_INBOX_VAULT_CMD = prev;
      fx.cleanup();
    }
  });
});
