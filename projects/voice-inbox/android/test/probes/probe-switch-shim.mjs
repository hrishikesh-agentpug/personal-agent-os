#!/usr/bin/env node
// Executes the auto-return's two page-side snippets against a stub page.
//
// The snippets are read OUT OF the Java source (SwitchSafetyShim.SHIM_JS and
// SwitchSafetyShim.PROBE_JS), so this probe runs the text that ships: their
// initialisers are plain Java string concatenations, which are also valid
// JavaScript. The PWA is not involved — the stub below stands in for the few
// things the snippets touch (document, navigator.mediaDevices, fetch, Date
// and the PWA's `state` global).
//
// Run:  node test/probes/probe-switch-shim.mjs      (any working directory)
// Exit code 0 = every scenario passed, 1 otherwise.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(here, '..', '..', 'app', 'src', 'main', 'java', 'com', 'personalagentos',
  'voiceinbox', 'SwitchSafetyShim.java');

const source = readFileSync(SOURCE, 'utf8').replace(/\r\n/g, '\n');

function constant(name) {
  const m = new RegExp('public static final String ' + name + ' =([\\s\\S]*?);\n').exec(source);
  if (!m) {
    console.log('FAIL: ' + name + ' was not found in SwitchSafetyShim.java');
    process.exit(1);
  }
  return new Function('return (' + m[1] + ')')();
}

const SHIM = constant('SHIM_JS');
const PROBE = constant('PROBE_JS');

// The one selector the probe may use for text fields. The stub answers ONLY
// this exact text, so a changed or mistyped selector in the snippet makes
// every text scenario fail instead of silently matching something else.
const TEXT_FIELDS = 'textarea,input:not([type]),input[type=text],input[type=search],'
  + 'input[type=email],input[type=tel],input[type=password],[contenteditable]';
const INPUT_KINDS = ['pointerdown', 'keydown', 'input', 'touchstart', 'scroll', 'wheel', 'paste'];

let nowMs = 1_700_000_000_000;
class FakeDate extends Date { static now() { return nowMs; } }

function field(o = {}) {
  return {
    tagName: 'TEXTAREA',
    disabled: false,
    hidden: false,
    isContentEditable: false,
    textContent: '',
    value: '',
    getClientRects() { return this.hidden ? [] : [{}]; },
    ...o,
  };
}

/** A stub page: what the snippets may touch, nothing else. */
function page(opts = {}) {
  const listeners = [];
  const tracks = [];
  const pending = [];
  let fetchCalls = 0;
  const bySelector = new Map([
    [TEXT_FIELDS, opts.fields || []],
    ['.mic-btn-rec', opts.recording ? [field({ tagName: 'BUTTON' })] : []],
    ['.mic-btn-inline[disabled]', opts.transcribing ? [field({ tagName: 'BUTTON', disabled: true })] : []],
  ]);
  const document = {
    querySelectorAll(sel) {
      if (opts.brokenDocument) throw new Error('boom');
      return bySelector.get(sel) || [];
    },
    querySelector(sel) {
      if (opts.brokenDocument) throw new Error('boom');
      return (bySelector.get(sel) || [])[0] || null;
    },
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
  };
  const mediaDevices = {
    getUserMedia() {
      if (opts.micDenied) return Promise.reject(new Error('NotAllowedError'));
      const track = { readyState: 'live' };
      tracks.push(track);
      return Promise.resolve({ getTracks: () => [track] });
    },
  };
  const baseFetch = function (input, init) {
    fetchCalls += 1;
    return new Promise((resolve, reject) => pending.push({ input, init, resolve, reject }));
  };
  const sandbox = {
    Date: FakeDate,
    document,
    navigator: { mediaDevices },
    fetch: baseFetch,
    console,
  };
  if (opts.state !== undefined) sandbox.state = opts.state;
  sandbox.window = sandbox;
  return {
    sandbox,
    context: vm.createContext(sandbox),
    listeners,
    tracks,
    pending,
    get fetchCalls() { return fetchCalls; },
  };
}

const run = (p, js) => vm.runInContext(js, p.context);
const tick = (ms) => { nowMs += ms; };
const fire = (p, type) => { for (const l of p.listeners) if (l.type === type) l.fn(); };

function raw(p) { return String(run(p, PROBE)); }
function answer(p) {
  const parts = raw(p).split('|').map((s, i) => (i < 4 ? decodeURIComponent(s) : Number(s)));
  return { flag: parts[0], busy: parts[0] === '1', why: parts[1], view: parts[2], conv: parts[3], idle: parts[4] };
}

let checks = 0;
let failed = 0;
function ok(name, cond) {
  checks += 1;
  if (!cond) {
    failed += 1;
    console.log('FAIL: ' + name);
  }
}

const idleList = (opts) => page({ state: { view: 'list', conversationId: null }, ...opts });

// --- install ----------------------------------------------------------------

{
  const p = idleList();
  run(p, SHIM);
  ok('the shim installs its record on the page', p.sandbox.__viReturn && typeof p.sandbox.__viReturn === 'object');
  const first = p.sandbox.__viReturn;
  run(p, SHIM);
  ok('a second install changes nothing (same record, no second wrap)',
    p.sandbox.__viReturn === first && p.sandbox.fetch.__viReturn === true);
  ok('every input kind is listened for, in the capture phase',
    INPUT_KINDS.every((k) => p.listeners.some((l) => l.type === k && l.capture === true))
      && p.listeners.length === INPUT_KINDS.length);
}
{
  const p = page({ micDenied: true });
  run(p, SHIM);
  let rejected = false;
  await run(p, 'navigator.mediaDevices.getUserMedia({audio:true})').catch(() => { rejected = true; });
  ok('a refused microphone request still refuses', rejected);
}
{
  const p = idleList();
  const base = p.sandbox.fetch;
  run(p, SHIM);
  const wrapped = p.sandbox.fetch;
  ok('fetch is replaced by a marked wrapper', wrapped !== base && wrapped.__viReturn === true);
  run(p, SHIM);
  ok('the wrapper is not wrapped again', p.sandbox.fetch === wrapped);
}

// --- an idle page -----------------------------------------------------------

{
  const p = idleList();
  run(p, SHIM);
  const a = answer(p);
  ok('an idle list page is not busy', !a.busy && a.why === '' && a.view === 'list' && a.conv === '');
  ok('the busy flag is written as 0 or 1', a.flag === '0');
  ok('the answer has five fields', raw(p).split('|').length === 5);
  ok('a probe without the shim installed still answers (busy = unknown input time)',
    answer(page({ state: { view: 'list' } })).view === 'list');
}
{
  const p = page();
  run(p, SHIM);
  const a = answer(p);
  ok('a page without the PWA state reads as an unknown view', !a.busy && a.view === '' && a.conv === '');
}
{
  const p = page({ state: { view: 'conversation', conversationId: 'vi-0c17e0c7576a' } });
  run(p, SHIM);
  const a = answer(p);
  ok('the conversation view names its conversation', a.view === 'conversation' && a.conv === 'vi-0c17e0c7576a');
}
{
  const p = page({ state: { view: 'settings', conversationId: 'vi-x' } });
  run(p, SHIM);
  ok('another view is reported as it is', answer(p).view === 'settings');
}
{
  const p = idleList();
  run(p, SHIM);
  const before = raw(p);
  tick(0);
  ok('the probe is read-only and repeatable', raw(p) === before && p.sandbox.__viReturn.sending === 0
    && p.tracks.length === 0 && p.pending.length === 0);
}

// --- typed text -------------------------------------------------------------

{
  const p = idleList({ fields: [field({ value: 'hello' })] });
  run(p, SHIM);
  const a = answer(p);
  ok('text in a text field is busy (text)', a.busy && a.why === 'text');
}
{
  const p = idleList({ fields: [field({ value: '   \n\t ' })] });
  run(p, SHIM);
  ok('whitespace alone in a field is not busy', !answer(p).busy);
}
{
  const p = idleList({ fields: [field({ tagName: 'DIV', isContentEditable: true, textContent: 'a note' })] });
  run(p, SHIM);
  const a = answer(p);
  ok('text in an editable block is busy', a.busy && a.why === 'text');
}
{
  const p = idleList({ fields: [field({ value: 'typed' }), field(), field({ value: '   ' })] });
  run(p, SHIM);
  ok('one field with text among empty ones is busy', answer(p).why === 'text');
}
{
  const p = idleList({ fields: [field({ value: 'x', disabled: true })] });
  run(p, SHIM);
  ok('a disabled field with text is not busy', !answer(p).busy);
}
{
  const p = idleList({ fields: [field({ value: 'x', hidden: true })] });
  run(p, SHIM);
  ok('an unrendered field with text is not busy', !answer(p).busy);
}
{
  const p = idleList({ fields: [field({ tagName: 'DIV', isContentEditable: false, textContent: 'A long answer' })] });
  run(p, SHIM);
  ok('a non-editable block that holds page text is not busy', !answer(p).busy);
}
{
  const p = idleList({ fields: [field(), field({ value: '' })] });
  run(p, SHIM);
  ok('empty fields are not busy', !answer(p).busy);
}

// --- recording --------------------------------------------------------------

{
  const p = idleList({ recording: true });
  run(p, SHIM);
  const a = answer(p);
  ok('a live record button is busy (recording)', a.busy && a.why === 'recording');
}
{
  const p = idleList({ transcribing: true });
  run(p, SHIM);
  const a = answer(p);
  ok('a transcribing record button is busy', a.busy && a.why === 'transcribing');
}
{
  const p = idleList();
  run(p, SHIM);
  await run(p, 'navigator.mediaDevices.getUserMedia({audio:true})');
  const a = answer(p);
  ok('a live microphone track is busy (microphone)', a.busy && a.why === 'microphone');
  p.tracks[0].readyState = 'ended';
  ok('an ended track is forgotten', !answer(p).busy && p.sandbox.__viReturn.tracks.length === 0);
}
{
  const p = idleList({ micDenied: true });
  run(p, SHIM);
  await run(p, 'navigator.mediaDevices.getUserMedia({audio:true})').catch(() => {});
  ok('a refused microphone leaves nothing behind', !answer(p).busy && p.sandbox.__viReturn.tracks.length === 0);
}

// --- sends ------------------------------------------------------------------

{
  const p = idleList();
  run(p, SHIM);
  const sending = run(p, "fetch('/api/v1/tasks', {method:'POST', body:'x'})");
  const a = answer(p);
  ok('a send in flight is busy (sending)', a.busy && a.why === 'sending');
  ok('the send reached the page\'s own fetch once', p.pending.length === 1 && p.fetchCalls === 1);
  p.pending[0].resolve({ ok: true });
  await sending;
  ok('a settled send is forgotten', !answer(p).busy);
}
{
  const p = idleList();
  run(p, SHIM);
  const sending = run(p, "fetch('/api/v1/tasks', {method:'POST'})");
  p.pending[0].reject(new Error('offline'));
  let caught = false;
  await sending.catch(() => { caught = true; });
  ok('a failed send still fails for the page', caught);
  ok('a failed send is forgotten', !answer(p).busy);
}
{
  const p = idleList();
  run(p, SHIM);
  const reply = { marker: 'reply-42' };
  const sending = run(p, "fetch('/api/v1/tasks', {method:'POST', body:'x'})");
  p.pending[0].resolve(reply);
  const got = await sending;
  ok("a send hands the server's reply back to the page", got === reply);
}
{
  const p = idleList();
  run(p, SHIM);
  const reply = { marker: 'reply-43' };
  const getting = run(p, "fetch('/api/v1/todos')");
  p.pending[0].resolve(reply);
  const got = await getting;
  ok('a read hands the reply back', got === reply);
}
{
  const p = idleList();
  run(p, SHIM);
  const boom = new Error('offline-44');
  const sending = run(p, "fetch('/api/v1/tasks', {method:'POST'})");
  p.pending[0].reject(boom);
  let caught = null;
  await sending.catch((e) => { caught = e; });
  ok('a failed send passes its own error through', caught === boom);
  ok('a failed send leaves the counter at 0', !answer(p).busy && run(p, '__viReturn.sending') === 0);
}
{
  const p = idleList();
  run(p, SHIM);
  const getting = run(p, "fetch('/api/v1/todos')");
  ok('a GET is not a send', !answer(p).busy && p.pending.length === 1);
  p.pending[0].resolve({ ok: true });
  await getting;
}
{
  const p = idleList();
  run(p, SHIM);
  const req = run(p, "fetch('/x', {method:'post'})");
  ok('a lower-case method counts as a send', answer(p).why === 'sending');
  p.pending[0].resolve({});
  await req;
}
{
  const p = idleList();
  run(p, SHIM);
  const req = run(p, "fetch({method:'POST', url:'/x'})");
  ok('a request object carrying the method counts', answer(p).why === 'sending');
  p.pending[0].resolve({});
  await req;
}
{
  const p = idleList();
  run(p, SHIM);
  const headed = run(p, "fetch('/x', {method:'HEAD'})");
  ok('a HEAD request is not a send', !answer(p).busy);
  p.pending[0].resolve({});
  await headed;
}
{
  const p = idleList();
  const early = p.sandbox.fetch('/x', { method: 'POST' }); // before the shim exists (page-finished injection)
  run(p, SHIM);
  ok('a send started before the shim is not counted', !answer(p).busy);
  p.pending[0].resolve({});
  await early;
}
{
  const p = idleList();
  run(p, SHIM);
  const one = run(p, "fetch('/x', {method:'POST'})");
  const two = run(p, "fetch('/y', {method:'POST'})");
  p.pending[0].resolve({});
  await one;
  ok('two sends in flight, one settled: still busy', answer(p).why === 'sending');
  p.pending[1].resolve({});
  await two;
  ok('both settled: not busy', !answer(p).busy);
}

// --- idle time --------------------------------------------------------------

{
  const p = idleList();
  run(p, SHIM);
  tick(5_000);
  ok('idle time counts from the install', answer(p).idle === 5_000);
}
{
  const p = idleList();
  run(p, SHIM);
  tick(60_000);
  fire(p, 'input');
  ok('an input event restarts the idle clock', answer(p).idle === 0);
}
{
  const p = idleList();
  run(p, SHIM);
  for (const kind of INPUT_KINDS) {
    tick(10_000);
    fire(p, kind);
    ok('a ' + kind + ' restarts the idle clock', answer(p).idle === 0);
  }
}
{
  const p = idleList({ fields: [field({ value: 'draft' })] });
  run(p, SHIM);
  tick(120_000);
  const a = answer(p);
  ok('an untouched page with text still in a field stays busy', a.busy && a.idle === 120_000);
}

// --- robustness -------------------------------------------------------------

{
  const p = page({ brokenDocument: true });
  run(p, SHIM);
  ok('a page the probe cannot read answers busy with an error', raw(p) === '1|error|||0');
}
{
  const p = idleList();
  run(p, SHIM);
  const literal = JSON.stringify(raw(p));
  ok('the answer JSON-encodes to the shape the Java parser reads (a string literal of five fields)',
    literal.startsWith('"') && literal.endsWith('"') && raw(p).split('|').length === 5);
}

console.log((failed === 0 ? 'PASS' : 'FAIL') + ' - ' + checks + ' checks, ' + failed + ' failed');
process.exit(failed === 0 ? 0 : 1);
