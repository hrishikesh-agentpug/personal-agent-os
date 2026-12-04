/**
 * A refused answer says WHY (2026-12-03). Drives the real POST
 * /tasks/:id/inputs/:requestId route, and the real public/app.js form card →
 * submitAnswer → api() → widgetError path on top of that same route.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateInputAnswer } from '../contracts.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { createInputRequest, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-refusal-reason';

const SRC = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'app.js'), 'utf8');

const QUESTION = 'What should the shop sign say?';
const LONG_QUESTION = 'Q'.repeat(75);

function makeFixture(kind: 'form' | 'text' | 'choice') {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-refusal-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(join(dir, 'telegram-topic-names.json'), '{}', 'utf8');
  const deps: RouteDeps = {
    db,
    config: { port: 8787, inboxTopic: '-1001234567890_0', sessionTtlHours: 168, pairingTtlMinutes: 10, minAudioBytes: 8192 },
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
  };
  const handle = createRouter(deps);
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const auth = `Bearer ${createSession(db, tenant.tenant_id, 168).token}`;
  const task = createTask(db, tenant.tenant_id, { source: 'text', requestText: 'Ask me' });
  transitionTask(db, tenant.tenant_id, task.task_id, 'routed', { eventKind: 'task.routed' });
  transitionTask(db, tenant.tenant_id, task.task_id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'ask' } });
  const params = kind === 'form'
    ? { steps: [{ id: 'sign', title: QUESTION, decide: 'Pick the wording.', options: [{ label: 'Open', note: 'Say open.' }] }] }
    : kind === 'choice' ? { options: ['Open'] } : {};
  const { request } = createInputRequest(db, tenant.tenant_id, task.task_id, { kind, prompt: 'Please answer', params });
  const path = `/api/v1/tasks/${task.task_id}/inputs/${request.request_id}`;

  const post = (body: Buffer, contentType: string) => {
    const url = new URL(path, 'http://127.0.0.1');
    const req: ApiRequest = {
      method: 'POST', pathname: url.pathname, query: url.searchParams,
      headers: { authorization: auth, 'content-type': contentType }, body, remoteAddress: '203.0.113.9',
    };
    return handle(req);
  };
  return {
    taskId: task.task_id,
    requestId: request.request_id,
    params,
    post,
    json: (body: unknown) => post(Buffer.from(JSON.stringify(body)), 'application/json'),
    cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

type Body = { ok: boolean; error?: string; message?: string };

async function refusal(kind: 'form' | 'text' | 'choice', answer: unknown): Promise<Body> {
  const fx = makeFixture(kind);
  try {
    const res = await fx.json(answer);
    assert.equal(res.status, 400);
    return res.body as Body;
  } finally {
    fx.cleanup();
  }
}

describe('route — an answer refusal carries a plain message', () => {
  it('over-limit form step: names the question, both counts', async () => {
    const body = await refusal('form', { kind: 'form', answers: { sign: 'x'.repeat(10001) } });
    assert.equal(body.message, `Your answer to "${QUESTION}" is too long: 10,001 characters, the limit is 10,000.`);
    assert.equal(body.error, 'form answer for step "sign" must be a string of 1..10000 chars');
  });

  it('empty and missing form step: asks for that question', async () => {
    for (const answers of [{ sign: '' }, {}]) {
      const body = await refusal('form', { kind: 'form', answers });
      assert.equal(body.message, `Please answer "${QUESTION}" before sending.`);
    }
  });

  it('a long question is cut to 60 chars; no question text reads "one step"', () => {
    // Request creation caps titles at 60, so these go to the validator directly.
    for (const [title, shown] of [[LONG_QUESTION, `"${'Q'.repeat(60)}…"`], ['', 'one step']]) {
      const result = validateInputAnswer(
        { kind: 'form', prompt: 'p', params: { steps: [{ id: 'sign', title, decide: '' }] } },
        { kind: 'form', answers: {} });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, `Please answer ${shown} before sending.`);
    }
  });

  it('multipart form refusal carries the message too', async () => {
    const fx = makeFixture('form');
    try {
      const payload = `--B\r\nContent-Disposition: form-data; name="sign"\r\n\r\n${'x'.repeat(10001)}\r\n--B--\r\n`;
      const res = await fx.post(Buffer.from(payload), 'multipart/form-data; boundary=B');
      assert.equal(res.status, 400);
      assert.match(String((res.body as Body).message), /10,001 characters, the limit is 10,000/);
    } finally {
      fx.cleanup();
    }
  });

  for (const kind of ['text', 'choice'] as const) {
    it(`over-limit and empty ${kind} value`, async () => {
      const long = await refusal(kind, { kind, value: 'x'.repeat(10001) });
      assert.equal(long.message, 'Your answer is too long: 10,001 characters, the limit is 10,000.');
      assert.equal(long.error, `${kind} value must be at most 10000 chars`);
      const empty = await refusal(kind, { kind, value: '' });
      assert.equal(empty.message, 'Please type or record an answer before sending.');
    });
  }
});

// ------------------------------------------------------------ client card --

class El {
  attrs: Record<string, string> = {};
  kids: unknown[] = [];
  listeners: Record<string, Array<() => unknown>> = {};
  dataset: Record<string, string> = {};
  parent: El | null = null;
  value = '';
  disabled = false;
  constructor(public tag: string) {}
  append(...k: unknown[]) {
    for (const c of k.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      if (c instanceof El) c.parent = this;
      this.kids.push(c);
    }
  }
  replaceChildren(...k: unknown[]) { this.kids = []; this.append(...k); }
  remove() { if (this.parent) this.parent.kids = this.parent.kids.filter((c) => c !== this); }
  setAttribute(k: string, v: unknown) { this.attrs[k] = String(v); }
  addEventListener(t: string, fn: () => unknown) { (this.listeners[t] ??= []).push(fn); }
  all(): El[] { return [this, ...this.kids.flatMap((c) => (c instanceof El ? c.all() : []))]; }
  querySelector(sel: string): El | null {
    return this.all().find((e) => (e.attrs['class'] ?? '').split(' ').includes(sel.slice(1))) ?? null;
  }
  text(): string { return this.kids.map((c) => (c instanceof El ? c.text() : String(c))).join(''); }
}

function h(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): El {
  const el = new El(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as () => unknown);
    else if (k !== 'dataset') el.attrs[k] = v === true ? '' : String(v);
  }
  el.append(...children);
  return el;
}

function between(start: string, end: RegExp): string {
  const at = SRC.indexOf(start);
  assert.ok(at !== -1, `anchor not found: ${start}`);
  const m = end.exec(SRC.slice(at + 1));
  assert.ok(m, `end not found for: ${start}`);
  return SRC.slice(at, at + 1 + m.index);
}
const NEXT_FN = /\n(?:async )?function \w+\(/;

/** Real ApiError + api + submitAnswer + widgetError + renderWidgetCard. */
function renderCard(fetch: unknown, req: unknown): El {
  const source = [
    /class ApiError extends Error \{[\s\S]*?\n\}/.exec(SRC)![0],
    between('async function api(', NEXT_FN),
    between('function widgetError(', NEXT_FN),
    between('async function submitAnswer(', NEXT_FN),
    between('const FORM_DRAFT_PREFIX', /\nfunction renderWidgetCard\(/),
    between('function renderWidgetCard(', NEXT_FN),
  ].join('\n');
  const stubs: Record<string, unknown> = {
    h, fetch,
    API: '/api/v1', getToken: () => 'tok', state: { offline: false, choice: new Map() },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: (fn: () => void) => { fn(); return 0; },
    document: { createTextNode: (t: string) => t },
    console: { warn: () => {} },
    parseParams: (r: { params: unknown }) => r.params,
    stepRecorderControls: () => null,
    markAnswered: () => {},
    checkIcon: () => null, planeIcon: () => null,
    clearSession: () => {}, showLogin: () => {}, showNotice: () => {}, clearNotice: () => {},
    describeFetchFailure: () => '', clientLogFailure: () => {}, perfNoteResponse: () => {},
    perfNow: () => 0, perfJson: () => {},
  };
  const factory = new Function(...Object.keys(stubs), `${source}\nreturn renderWidgetCard;`);
  const render = factory(...Object.values(stubs)) as (taskId: string, r: unknown) => El;
  return render('vi-card', req);
}

const fakeResponse = (status: number, body: unknown) => ({
  status, ok: status < 400, headers: { get: () => null }, json: async () => body,
});

const CARD_REQ = {
  request_id: 'req-1', kind: 'form', prompt: 'p',
  params: { steps: [{ id: 'sign', title: QUESTION, options: [{ label: 'Open' }] }] },
};

async function submitTyped(card: El, text: string): Promise<string> {
  const field = card.all().find((e) => e.attrs['class'] === 'field wizard-escape')!;
  field.value = text;
  for (const fn of field.listeners['input'] ?? []) fn();
  const send = card.all().find((e) => e.attrs['aria-label'] === 'Submit answers')!;
  for (const fn of send.listeners['click'] ?? []) await fn();
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
  return card.querySelector('.widget-error-line')?.text() ?? '';
}

describe('client — the form card shows why the answer was refused', () => {
  it('real route refusal reaches the card as the plain message', async () => {
    const fx = makeFixture('form');
    try {
      const card = renderCard(async (_url: string, init: { body: string }) => {
        const res = await fx.json(JSON.parse(init.body));
        return fakeResponse(res.status, res.body);
      }, { ...CARD_REQ, request_id: fx.requestId });
      assert.equal(await submitTyped(card, 'x'.repeat(10001)),
        `Your answer to "${QUESTION}" is too long: 10,001 characters, the limit is 10,000.`);
    } finally {
      fx.cleanup();
    }
  });

  const cases: Array<[string, number, unknown, string]> = [
    ['message wins', 400, { ok: false, error: 'tech', message: 'Plain words.' }, 'Plain words.'],
    ['error only', 400, { ok: false, error: 'tech reason' }, 'The app refused this: tech reason'],
    ['error cut to 200', 409, { ok: false, error: 'e'.repeat(300) }, 'The app refused this: ' + 'e'.repeat(200)],
    ['neither', 400, { ok: false }, 'Something went wrong.'],
    ['5xx unchanged', 500, { ok: false, error: 'tech', message: 'Plain words.' }, 'Something went wrong on the server.'],
    ['403 unchanged', 403, { ok: false, error: 'tech', message: 'Plain words.' }, 'You do not have permission to do that.'],
  ];
  for (const [name, status, body, expected] of cases) {
    it(name, async () => {
      const card = renderCard(async () => fakeResponse(status, body), CARD_REQ);
      assert.equal(await submitTyped(card, 'hello'), expected);
    });
  }
});
