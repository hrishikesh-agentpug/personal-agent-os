/**
 * Settings → TOTP login codes (2026-11-11, voice task vi-d4dfcf7ed163).
 *
 * Two halves, joined end to end over the REAL router and REAL producer:
 *
 *  - `computeTotp` against the six RFC 6238 Appendix B SHA-1 vectors (verified
 *    independently 2026-11-11) plus a normalization case (lowercase, spaces,
 *    unpadded);
 *  - the live route `GET /api/v1/settings/totp` over a stubbed vault CLI
 *    (`VOICE_INBOX_VAULT_CMD` -> a tiny node script; the real vault is never
 *    called and no real secret appears anywhere in this file — the stub
 *    secret is the public RFC 6238 reference secret).
 *
 * During the RED phase the module under test does not exist yet, so every
 * reach into it goes through a dynamic import read at run time (the AF-01
 * rule 8 pattern): the file compiles, and each case fails at run time.
 */

import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter, type RouteDeps } from '../routes.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';
import type { VoiceInboxConfig } from '../config.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-settings-totp';

// Public RFC 6238 Appendix B reference secret: base32 for ASCII
// "12345678901234567890". NOT a credential.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const STUB_PASSWORD = 'stub-pw-0001-not-real';

// ---------------------------------------------------------------------------
// Module under test — dynamic import so the RED phase stays compile-clean
// ---------------------------------------------------------------------------

let totpJsPath = '../settings-totp.js';
async function totpMod(): Promise<Record<string, unknown>> {
  return (await import(totpJsPath)) as unknown as Record<string, unknown>;
}

interface TotpMod {
  computeTotp: (secretB32: string, nowMs: number) => string;
  totpSnapshot: (opts?: { nowMs?: number }) => Promise<unknown>;
  resetTotpCodeCacheForTests: () => void;
}

async function mod(): Promise<TotpMod> {
  const m = await totpMod();
  return {
    computeTotp: m['computeTotp'] as TotpMod['computeTotp'],
    totpSnapshot: m['totpSnapshot'] as TotpMod['totpSnapshot'],
    resetTotpCodeCacheForTests: m['resetTotpCodeCacheForTests'] as TotpMod['resetTotpCodeCacheForTests'],
  };
}

// ---------------------------------------------------------------------------
// Stub vault CLI (synthetic values ONLY)
// ---------------------------------------------------------------------------

const STUB_SOURCE_TEMPLATE = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const stubDir = '__STUB_DIR__';
appendFileSync(join(stubDir, 'calls.log'), args.join(' ') + '\\n', 'utf8');
if (args[0] === 'list') {
  const out = [
    { service: 'acme-portal', username: 'op@example.test', note: 'Main login.', updated_at: '2026-11-01T10:00:00Z', fields: ['totp_secret'], password: ${JSON.stringify(STUB_PASSWORD)} },
    { service: 'bank.demo', username: 'demo-user', note: '', updated_at: '2026-10-15T08:30:00Z', fields: [] },
  ];
  console.log(JSON.stringify(out));
} else if (args[0] === 'get' && args[1] === '--service') {
  if (args[2] === 'acme-portal') {
    console.log(JSON.stringify({ ok: true, service: args[2], username: 'op@example.test', password: ${JSON.stringify(STUB_PASSWORD)}, fields: { totp_secret: ${JSON.stringify(RFC_SECRET)} } }));
  } else {
    console.log(JSON.stringify({ ok: false, error: 'not_found', service: args[2] }));
    process.exit(1);
  }
} else { process.exit(2); }
`;

const BOOM_SOURCE = `console.log('boom'); process.exit(1);`;

// ---------------------------------------------------------------------------
// Router fixture (same shape as settings-passwords.test.ts)
// ---------------------------------------------------------------------------

interface Fixture {
  dir: string;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  cleanup: () => void;
}

let stubDir = '';
let stubPath = '';
let boomPath = '';
let callsLogPath = '';
let prevVaultCmd: string | undefined;

before(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'vi-totp-stub-'));
  stubPath = join(stubDir, 'stub.mjs');
  // JSON.stringify the path so Windows backslashes survive inside the stub source.
  writeFileSync(stubPath, STUB_SOURCE_TEMPLATE.split("'__STUB_DIR__'").join(JSON.stringify(stubDir)), 'utf8');
  boomPath = join(stubDir, 'boom.mjs');
  writeFileSync(boomPath, BOOM_SOURCE, 'utf8');
  callsLogPath = join(stubDir, 'calls.log');
  prevVaultCmd = process.env.VOICE_INBOX_VAULT_CMD;
  process.env.VOICE_INBOX_VAULT_CMD = JSON.stringify([process.execPath, stubPath]);
});

after(() => {
  if (prevVaultCmd === undefined) delete process.env.VOICE_INBOX_VAULT_CMD;
  else process.env.VOICE_INBOX_VAULT_CMD = prevVaultCmd;
  rmSync(stubDir, { recursive: true, force: true });
});

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-settings-totp-'));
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
    commandAuditPath: join(dir, 'logs', 'command-audit.jsonl'),
  };
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    dir,
    handle: createRouter(deps),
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

/** Calls log lines, after clearing whatever came before. */
function getLines(): string[] {
  if (!existsSync(callsLogPath)) return [];
  return readFileSync(callsLogPath, 'utf8').split('\n').filter(Boolean);
}

function clearCallsLog(): void {
  rmSync(callsLogPath, { force: true });
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

describe('Settings → TOTP API', () => {
  it('T1: computeTotp matches the six RFC 6238 SHA-1 vectors', async () => {
    const { computeTotp } = await mod();
    const vectors: Array<[number, string]> = [
      [59, '287082'],
      [1111111109, '081804'],
      [1111111111, '050471'],
      [1234567890, '005924'],
      [2000000000, '279037'],
      [20000000000, '353130'],
    ];
    for (const [t, expected] of vectors) {
      assert.equal(computeTotp(RFC_SECRET, t * 1000), expected, `t=${t}`);
    }
  });

  it('T2: computeTotp normalizes lowercase, spaces and unpadded secrets', async () => {
    const { computeTotp } = await mod();
    assert.equal(computeTotp(' gezd gnbvgy3tqojqgezdgnbvgy3tqojq ', 59000), '287082');
  });

  it('T3: GET /api/v1/settings/totp returns one account and never the secret', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(req('GET', '/api/v1/settings/totp', fx.auth));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; accounts: Array<Record<string, unknown>> };
      assert.equal(body.ok, true);
      assert.equal(body.accounts.length, 1, 'only the totp_secret entry appears');
      const acct = body.accounts[0];
      assert.equal(acct['service'], 'acme-portal');
      assert.equal(acct['username'], 'op@example.test');
      assert.match(String(acct['code']), /^\d{6}$/);
      const sr = acct['seconds_remaining'];
      assert.ok(typeof sr === 'number' && Number.isInteger(sr) && sr >= 1 && sr <= 30, `seconds_remaining int 1..30, got ${String(sr)}`);
      const raw = JSON.stringify(res.body);
      assert.ok(!raw.includes('GEZDGNBVGY3TQOJQ'), 'the base32 secret must never leave the process');
      assert.ok(!raw.includes('stub-pw-0001'), 'the reveal password must never ride along');
    } finally {
      fx.cleanup();
    }
  });

  it('T4: the code cache spawns the vault once per 30 s window under injected clock', async () => {
    const { totpSnapshot, resetTotpCodeCacheForTests } = await mod();
    resetTotpCodeCacheForTests();
    clearCallsLog();
    const first = (await totpSnapshot({ nowMs: 1_700_000_000_000 })) as { ok: boolean; accounts: Array<{ code: string }> };
    const second = (await totpSnapshot({ nowMs: 1_700_000_005_000 })) as { ok: boolean; accounts: Array<{ code: string }> };
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.accounts.length, 1);
    assert.equal(first.accounts[0].code, second.accounts[0].code, 'same window -> same code');
    const gets = getLines().filter((l) => l === 'get --service acme-portal');
    assert.equal(gets.length, 1, `one vault get per window, got ${gets.length}`);
    const third = (await totpSnapshot({ nowMs: 1_700_000_031_000 })) as { ok: boolean; accounts: Array<{ code: string }> };
    assert.equal(third.ok, true);
    assert.equal(third.accounts.length, 1);
    const getsAfter = getLines().filter((l) => l === 'get --service acme-portal');
    assert.equal(getsAfter.length, 2, 'next window -> a second vault get');
  });

  it('T5: a down vault is 500 totp unavailable', async () => {
    const fx = makeFixture();
    const prev = process.env.VOICE_INBOX_VAULT_CMD;
    process.env.VOICE_INBOX_VAULT_CMD = JSON.stringify([process.execPath, boomPath]);
    try {
      const res = await fx.handle(req('GET', '/api/v1/settings/totp', fx.auth));
      assert.equal(res.status, 500);
      assert.deepEqual(res.body, { ok: false, error: 'totp unavailable' });
    } finally {
      process.env.VOICE_INBOX_VAULT_CMD = prev;
      fx.cleanup();
    }
  });

  it('T6: POST /api/v1/settings/totp is 405 method not allowed', async () => {
    const fx = makeFixture();
    try {
      const res = await fx.handle(req('POST', '/api/v1/settings/totp', fx.auth));
      assert.equal(res.status, 405);
      assert.deepEqual(res.body, { ok: false, error: 'method not allowed' });
    } finally {
      fx.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// UI: the real Passwords pane from public/app.js over the real router. The
// Login codes block lives inside the Passwords pane and polls
// GET /api/v1/settings/totp while the pane is open; the `api` below goes
// straight into the router above, so the cards render REAL server output.
// ---------------------------------------------------------------------------

const APP_JS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'app.js');

interface FakeEl {
  tag: string;
  attrs: Record<string, unknown>;
  kids: unknown[];
  hidden: boolean;
  style: Record<string, string>;
  replaceChildren: (...kids: unknown[]) => void;
}

function makeEl(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): FakeEl {
  const el: FakeEl = {
    tag,
    attrs: { ...(attrs ?? {}) },
    kids: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    hidden: false,
    style: {},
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
function buttonIn(root: FakeEl, label: string): FakeEl | undefined {
  return walk(root).find((e) => e.tag === 'button' && textOf(e) === label);
}
async function click(el: FakeEl): Promise<void> {
  const fn = el.attrs['onclick'];
  assert.equal(typeof fn, 'function');
  await (fn as () => unknown)();
}
/** Spin on setImmediate (not setTimeout — this must keep working while
 *  mock.timers owns the clock) until pred() holds or ~10 s pass. */
async function waitFor(pred: () => boolean): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < 10_000) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

interface UiHandle {
  pane: FakeEl;
  passwordsHideAll: () => void;
  totpCalls: () => number;
}

/** Slices the real Settings → Passwords window (the TOTP block lives inside
 *  it) and wires its api() into the real router fixture. */
function loadUi(fx: Fixture, notices: string[]): UiHandle {
  const src = readFileSync(APP_JS_PATH, 'utf8');
  const start = src.indexOf('// Settings → Passwords (2026-11-09)');
  const end = src.indexOf('// Desktop master-detail split');
  assert.ok(start !== -1 && end > start, 'app.js settings-passwords slice anchors found');
  const slice = src.slice(start, end);
  const factory = new Function(
    'h', 'api', 'showNotice', 'emptyBlock',
    `${slice}\n; return { settingsPasswordsPane, passwordsHideAll };`,
  );
  let totpCallCount = 0;
  const realApi = async (path: string, opts: { method?: string } = {}): Promise<unknown> => {
    if (path === '/settings/totp') totpCallCount += 1;
    const res = await fx.handle(req(opts.method ?? 'GET', '/api/v1' + path, fx.auth));
    if (res.status !== 200) throw new Error('status ' + res.status);
    return res.body;
  };
  // document without addEventListener -> the visibility hook skips by its own guard.
  (globalThis as unknown as { document: unknown }).document = {};
  const fns = factory(
    makeEl,
    realApi,
    (m: unknown) => { notices.push(String(m)); },
    (title: string, hint: string) => makeEl('div', { class: 'empty' }, title, hint),
  ) as { settingsPasswordsPane: () => FakeEl; passwordsHideAll: () => void };
  const pane = fns.settingsPasswordsPane();
  return { pane, passwordsHideAll: fns.passwordsHideAll, totpCalls: () => totpCallCount };
}

describe('Settings → TOTP UI', () => {
  it('U1: each account renders service, username, the live grouped code and a countdown', async () => {
    const fx = makeFixture();
    const notices: string[] = [];
    let ui: UiHandle | null = null;
    try {
      ui = loadUi(fx, notices);
      await waitFor(() => byClass(ui!.pane, 'totp-card').length > 0);
      const cards = byClass(ui.pane, 'totp-card');
      assert.equal(cards.length, 1, 'only the totp_secret entry renders a card');
      const text = textOf(cards[0]);
      assert.match(text, /acme-portal/);
      assert.match(text, /op@example\.test/);
      const codeBtn = walk(cards[0]).find((e) => e.tag === 'button' && /^\d{3} \d{3}$/.test(textOf(e)));
      assert.ok(codeBtn, 'the 6-digit code renders grouped as "123 456"');
      const digits = textOf(codeBtn).replace(/\s/g, '');
      // The digits must be the REAL live RFC code (window-boundary safe).
      const { computeTotp } = await mod();
      const now = Date.now();
      const live = [now - 30_000, now, now + 30_000].map((t) => computeTotp(RFC_SECRET, t));
      assert.ok(live.includes(digits), `displayed code ${digits} must be the computed live code`);
      assert.match(textOf(cards[0]), /\b\d{1,2}s\b/, 'a seconds-remaining countdown shows');
      assert.ok(textOf(ui.pane).includes('Login codes'), 'the section is titled Login codes');
    } finally {
      if (ui) ui.passwordsHideAll();
      fx.cleanup();
    }
  });

  it('U2: tapping the code copies the raw 6 digits and says Copied', async () => {
    const fx = makeFixture();
    const notices: string[] = [];
    let ui: UiHandle | null = null;
    const written: string[] = [];
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText: async (v: string) => { written.push(v); } } },
    });
    try {
      ui = loadUi(fx, notices);
      await waitFor(() => byClass(ui!.pane, 'totp-card').length > 0);
      const card = byClass(ui.pane, 'totp-card')[0];
      const codeBtn = walk(card).find((e) => e.tag === 'button' && /^\d{3} \d{3}$/.test(textOf(e)));
      assert.ok(codeBtn, 'the code itself is the copy affordance');
      await click(codeBtn);
      assert.equal(written.length, 1, 'one clipboard write');
      assert.match(written[0], /^\d{6}$/, 'the clipboard gets the raw 6 digits');
      assert.deepEqual(notices, ['Copied.']);
    } finally {
      if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
      if (ui) ui.passwordsHideAll();
      fx.cleanup();
    }
  });

  it('U3: an empty vault shows the plain no-entries line', async () => {
    const fx = makeFixture();
    const notices: string[] = [];
    let ui: UiHandle | null = null;
    const prev = process.env.VOICE_INBOX_VAULT_CMD;
    const emptyStub = join(stubDir, 'empty.mjs');
    writeFileSync(emptyStub, "console.log('[]');", 'utf8');
    process.env.VOICE_INBOX_VAULT_CMD = JSON.stringify([process.execPath, emptyStub]);
    try {
      ui = loadUi(fx, notices);
      await waitFor(() => textOf(ui!.pane).includes('No TOTP entries'));
      assert.match(textOf(ui.pane), /No saved passwords/, 'the passwords empty state is unchanged');
    } finally {
      process.env.VOICE_INBOX_VAULT_CMD = prev;
      if (ui) ui.passwordsHideAll();
      fx.cleanup();
    }
  });

  it('U4: the poll refreshes about every 5 s and stops when the pane is gone', async () => {
    const fx = makeFixture();
    const notices: string[] = [];
    let ui: UiHandle | null = null;
    try {
      // Mock the clock BEFORE the pane exists, so the poll chain is born on
      // the mocked clock and tick() drives it deterministically.
      mock.timers.enable({ apis: ['setTimeout'] });
      ui = loadUi(fx, notices);
      await waitFor(() => byClass(ui!.pane, 'totp-card').length > 0);
      const before = ui.totpCalls();
      // MockTimers fires only timers scheduled before each tick() call, so
      // the chain is driven one second at a time.
      for (let i = 0; i < 5; i++) mock.timers.tick(1000);
      assert.ok(ui.totpCalls() > before, 'an open pane refreshes its codes');
      const during = ui.totpCalls();
      ui.passwordsHideAll(); // the SAME funnel a view or section change rides
      for (let i = 0; i < 60; i++) mock.timers.tick(1000);
      assert.equal(ui.totpCalls(), during, 'a gone pane never fetches again');
    } finally {
      mock.timers.reset();
      if (ui) ui.passwordsHideAll();
      fx.cleanup();
    }
  });

  it('U5: a failed endpoint shows one inline notice and retries on the next poll', async () => {
    const fx = makeFixture();
    const notices: string[] = [];
    let ui: UiHandle | null = null;
    const prev = process.env.VOICE_INBOX_VAULT_CMD;
    process.env.VOICE_INBOX_VAULT_CMD = JSON.stringify([process.execPath, boomPath]);
    try {
      mock.timers.enable({ apis: ['setTimeout'] });
      ui = loadUi(fx, notices);
      await waitFor(() => textOf(ui!.pane).includes("Couldn't load the login codes"));
      assert.equal(byClass(ui.pane, 'totp-card').length, 0, 'no cards after a failed fetch');
      assert.equal(ui.totpCalls(), 1);
      for (let i = 0; i < 5; i++) mock.timers.tick(1000);
      assert.equal(ui.totpCalls(), 2, 'the poll retries on its next tick');
    } finally {
      mock.timers.reset();
      process.env.VOICE_INBOX_VAULT_CMD = prev;
      if (ui) ui.passwordsHideAll();
      fx.cleanup();
    }
  });
});
