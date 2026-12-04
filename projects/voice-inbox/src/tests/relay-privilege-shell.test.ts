/**
 * D7 relay-path privilege reduction — the shell side (cloud-gateway contract 11,
 * WP-03, 2026-11-18).
 *
 * Over the gateway relay the Passwords and TOTP surfaces must refuse with a
 * plain, actionable sentence ("turn on Tailscale"), not a retry button that
 * hammers a permanent 403. The server word lives in src/routes.ts
 * (PRIVATE_NETWORK_REQUIRED); public/app.js carries its client twin plus the
 * operator copy, pinned here byte-for-byte against the server constant.
 *
 * The behaviour tests slice the same app.js window the settings-passwords /
 * settings-totp harnesses use and drive `api` directly (no router): a refusal
 * is `Object.assign(new Error('x'), { status: 403, serverError: 'private
 * network required' })` — exactly what api() surfaces from that body. Any
 * other failure keeps today's texts.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(process.env.APP_JS || join(PKG_ROOT, 'public', 'app.js'), 'utf8'); // APP_JS: mutation-proof override
const ROUTES_SRC = readFileSync(join(PKG_ROOT, 'src', 'routes.ts'), 'utf8');

const PRIVATE_NETWORK_REQUIRED = 'private network required';
const PRIVATE_NETWORK_COPY =
  'Passwords and login codes open only over your private connection. Turn on Tailscale, then open this page again.';

function refusalErr(): Error {
  return Object.assign(new Error('x'), { status: 403, serverError: PRIVATE_NETWORK_REQUIRED });
}
function serverErr(): Error {
  return Object.assign(new Error('x'), { status: 500 });
}

// --- Fake DOM helpers (settings-passwords.test.ts idiom) ---------------------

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
function buttonIn(root: FakeEl, label: string): FakeEl | undefined {
  return walk(root).find((e) => e.tag === 'button' && textOf(e) === label);
}
async function click(el: FakeEl): Promise<void> {
  const fn = el.attrs['onclick'];
  assert.equal(typeof fn, 'function');
  await (fn as () => unknown)();
}
/** Spin on setImmediate (works while mock.timers owns setTimeout). */
async function waitFor(pred: () => boolean): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < 10_000) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

// --- The sliced window -------------------------------------------------------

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

function loadPane(notices: string[], apiImpl: (path: string) => Promise<unknown>): PwApi {
  const slice = sliceBetween(APP_SRC, '// Settings → Passwords (2026-11-09)', '// Desktop master-detail split');
  const factory = new Function(
    'h', 'api', 'showNotice', 'emptyBlock',
    `${slice}\n; return { settingsPasswordsPane, passwordsHideAll };`
  );
  // document without addEventListener -> the visibility hook skips by its own guard.
  (globalThis as unknown as { document: unknown }).document = {};
  return factory(
    makeEl,
    apiImpl,
    (m: unknown) => { notices.push(String(m)); },
    (title: string, hint: string) => makeEl('div', { class: 'empty' }, title, hint)
  ) as PwApi;
}

describe('D7 relay privilege — shell side (WP-03)', () => {
  it('twin pin: routes.ts owns the refusal word, app.js carries the twin + the exact copy', () => {
    assert.ok(
      ROUTES_SRC.includes("export const PRIVATE_NETWORK_REQUIRED = 'private network required';"),
      'src/routes.ts must declare the refusal constant (contract 15 owner)'
    );
    assert.ok(
      APP_SRC.includes("const PRIVATE_NETWORK_REQUIRED = 'private network required';"),
      'public/app.js must carry the byte twin of the refusal constant'
    );
    assert.ok(APP_SRC.includes(PRIVATE_NETWORK_COPY), 'app.js must carry the exact operator copy sentence');
  });

  it('a relay refusal on the password list renders the plain sentence, no Try again button', async () => {
    const notices: string[] = [];
    const pw = loadPane(notices, async () => { throw refusalErr(); });
    const pane = pw.settingsPasswordsPane();
    await waitFor(() => textOf(pane) !== 'Loading…');
    const text = textOf(pane);
    assert.ok(text.includes(PRIVATE_NETWORK_COPY), 'the pane explains the private-network requirement');
    assert.ok(!text.includes("Couldn't load your passwords"), "today's error text is gone on a refusal");
    assert.ok(!buttonIn(pane, 'Try again'), 'no retry button hammers a permanent 403');
  });

  it('a plain server failure keeps today\'s texts and the Try again button', async () => {
    const notices: string[] = [];
    const pw = loadPane(notices, async () => { throw serverErr(); });
    const pane = pw.settingsPasswordsPane();
    await waitFor(() => textOf(pane) !== 'Loading…');
    const text = textOf(pane);
    assert.ok(text.includes("Couldn't load your passwords. Try again."), 'today\'s error text stays');
    assert.ok(buttonIn(pane, 'Try again'), 'retry stays available for a transient failure');
    assert.ok(!text.includes(PRIVATE_NETWORK_COPY), 'no private-network copy on an ordinary failure');
  });

  it('a relay refusal on reveal pushes the sentence through showNotice', async () => {
    const notices: string[] = [];
    let calls = 0;
    const pw = loadPane(notices, async (path: string) => {
      calls += 1;
      if (calls === 1) {
        return { entries: [{ service: 'acme', username: 'u', note: '', updated_at: '2026-11-01T10:00:00Z', fields: [] }] };
      }
      void path;
      throw refusalErr();
    });
    const pane = pw.settingsPasswordsPane();
    await waitFor(() => byClass(pane, 'pw-card').length === 1);
    await click(buttonIn(byClass(pane, 'pw-card')[0], 'Show')!);
    await waitFor(() => notices.length > 0);
    assert.ok(notices.some((n) => n.includes(PRIVATE_NETWORK_COPY)), 'the refusal sentence is shown');
    assert.ok(!notices.some((n) => n.includes("Couldn't show this password")), "today's reveal text is gone on a refusal");
  });

  it('an ordinary reveal failure keeps today\'s notice', async () => {
    const notices: string[] = [];
    let calls = 0;
    const pw = loadPane(notices, async () => {
      calls += 1;
      if (calls === 1) {
        return { entries: [{ service: 'acme', username: 'u', note: '', updated_at: '2026-11-01T10:00:00Z', fields: [] }] };
      }
      throw serverErr();
    });
    const pane = pw.settingsPasswordsPane();
    await waitFor(() => byClass(pane, 'pw-card').length === 1);
    await click(buttonIn(byClass(pane, 'pw-card')[0], 'Show')!);
    await waitFor(() => notices.length > 0);
    assert.ok(notices.some((n) => n.includes("Couldn't show this password. Try again.")), "today's reveal text stays");
    assert.ok(!notices.some((n) => n.includes(PRIVATE_NETWORK_COPY)), 'no private-network copy on an ordinary failure');
  });

  it('a relay refusal on the codes fetch shows the sentence and the poll stops (10 ticks, no further calls)', async () => {
    const notices: string[] = [];
    let totpCalls = 0;
    const pw = loadPane(notices, async (path: string) => {
      if (path === '/settings/totp') {
        totpCalls += 1;
        throw refusalErr();
      }
      return { entries: [] };
    });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pane = pw.settingsPasswordsPane();
      await waitFor(() => textOf(pane).includes('No saved passwords'));
      await waitFor(() => textOf(pane).includes(PRIVATE_NETWORK_COPY));
      assert.equal(totpCalls, 1, 'exactly one codes fetch before the ticks');
      for (let i = 0; i < 10; i++) {
        await new Promise<void>((r) => setImmediate(r));
        mock.timers.tick(1000);
      }
      assert.equal(totpCalls, 1, 'the 5 s poll never retries a permanent relay refusal');
    } finally {
      mock.timers.reset();
    }
  });

  it('an ordinary codes failure keeps today\'s retry cadence', async () => {
    const notices: string[] = [];
    let totpCalls = 0;
    const pw = loadPane(notices, async (path: string) => {
      if (path === '/settings/totp') {
        totpCalls += 1;
        throw serverErr();
      }
      return { entries: [] };
    });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pane = pw.settingsPasswordsPane();
      await waitFor(() => textOf(pane).includes("Couldn't load the login codes"));
      assert.equal(totpCalls, 1);
      await new Promise<void>((r) => setImmediate(r));
      mock.timers.tick(1000);
      await new Promise<void>((r) => setImmediate(r));
      mock.timers.tick(1000);
      await new Promise<void>((r) => setImmediate(r));
      mock.timers.tick(1000);
      assert.equal(totpCalls, 1, 'no refetch inside the ~5 s window');
      await new Promise<void>((r) => setImmediate(r));
      mock.timers.tick(1000);
      await new Promise<void>((r) => setImmediate(r));
      mock.timers.tick(1000);
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(totpCalls, 2, 'the poll still retries an ordinary failure after ~5 s');
    } finally {
      mock.timers.reset();
    }
  });
});
