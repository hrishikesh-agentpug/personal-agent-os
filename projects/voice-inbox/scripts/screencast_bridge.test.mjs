// Unit tests for screencast_bridge.mjs pure helpers (AI-246 WP-C + WP-G).
// Zero-dep: node:test + node:assert only. The live WS round-trip is covered
// by the stage-4 manual smoke (a zero-dep WS server is impractical).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseArgs,
  readConfigKey,
  readVoiceInboxPort,
  resolveConfig,
  pickTarget,
  tabFollowDecision,
  shouldSendFrame,
  shouldKeepalive,
  decodeFrameData,
  screencastAckMessage,
  startScreencastMessage,
  frameUrl,
  liveUrl,
  emulationEnableMessages,
  inputPollUrl,
  parseInputPollResponse,
  injectCommandMessages,
  jpegDimensions,
  frameCssScale,
  scaleInputCommand,
  MEMBER_BRIDGE_REFUSAL,
  memberRequestAllowed,
  createRequestInterceptor,
} from './screencast_bridge.mjs';

// PA_HOME points at a dir that does not exist so the config-fallback scan
// can never read the operator's real ~/.pa/config.yaml mid-test.
const NO_PA_HOME = join(tmpdir(), 'screencast-bridge-no-such-pa-home');
const ENV = { PA_SCREENCAST_INGEST_TOKEN: 'tok-123', PA_HOME: NO_PA_HOME };

const FIXTURE_YAML = [
  'voice_inbox:',
  '  port: 8787',
  '  screencast_ingest_token: cfg-token-456',
  'browser:',
  '  cdp_port: 9333',
  '',
].join('\n');

function fixturePaHome(yaml = FIXTURE_YAML) {
  const dir = mkdtempSync(join(tmpdir(), 'screencast-bridge-'));
  writeFileSync(join(dir, 'config.yaml'), yaml);
  return dir;
}

test('parseArgs: valued flags and bare flags', () => {
  assert.deepEqual(parseArgs(['--task', 'vi-1', '--fps', '5', '--dry']), {
    task: 'vi-1',
    fps: '5',
    dry: true,
  });
});

test('resolveConfig: env defaults apply, CLI flags win', () => {
  const cfg = resolveConfig({ task: 'vi-1' }, ENV);
  assert.equal(cfg.cdpPort, 9222);
  assert.equal(cfg.viPort, 8787);
  assert.equal(cfg.quality, 60);
  assert.equal(cfg.maxWidth, 1024);
  assert.equal(cfg.maxHeight, 768);
  assert.equal(cfg.fps, 10);
  assert.equal(cfg.targetId, undefined);
  assert.equal(cfg.token, 'tok-123');

  const over = resolveConfig(
    { task: 'vi-2', 'cdp-port': '9333', fps: '2.5', 'target-id': 'T9' },
    { ...ENV, PA_BROWSER_CDP_PORT: '9223', VOICE_INBOX_PORT: '9999' }
  );
  assert.equal(over.cdpPort, 9333); // flag beats env
  assert.equal(over.viPort, 9999); // env beats default
  assert.equal(over.fps, 2.5);
  assert.equal(over.targetId, 'T9');
});

test('resolveConfig: --task and PA_SCREENCAST_INGEST_TOKEN are required', () => {
  assert.throws(() => resolveConfig({}, ENV), /--task is required/);
  assert.throws(() => resolveConfig({ task: true }, ENV), /--task is required/);
  assert.throws(
    () => resolveConfig({ task: 'vi-1' }, { PA_HOME: NO_PA_HOME }),
    /PA_SCREENCAST_INGEST_TOKEN is not set/
  );
});

test('resolveConfig: range validation', () => {
  assert.throws(() => resolveConfig({ task: 't', quality: '700' }, ENV), /--quality must be 0..100/);
  assert.throws(() => resolveConfig({ task: 't', 'cdp-port': '70000' }, ENV), /--cdp-port must be 1..65535/);
  assert.throws(() => resolveConfig({ task: 't', fps: '0' }, ENV), /--fps must be > 0/);
  assert.throws(() => resolveConfig({ task: 't', 'max-width': 'x' }, ENV), /--max-width must be an integer/);
});

const TARGETS = [
  { id: 'BG', type: 'service_worker', webSocketDebuggerUrl: 'ws://x/bg' },
  { id: 'P1', type: 'page', title: 'newest', webSocketDebuggerUrl: 'ws://x/p1' },
  { id: 'P2', type: 'page', title: 'older', webSocketDebuggerUrl: 'ws://x/p2' },
];

test('pickTarget: first type:"page" wins (recency order), non-page skipped', () => {
  assert.equal(pickTarget(TARGETS).id, 'P1');
  assert.equal(pickTarget(TARGETS, undefined).webSocketDebuggerUrl, 'ws://x/p1');
});

test('pickTarget: --target-id selects by id regardless of type', () => {
  assert.equal(pickTarget(TARGETS, 'P2').id, 'P2');
  assert.equal(pickTarget(TARGETS, 'BG').id, 'BG');
});

test('pickTarget: clear failures', () => {
  assert.throws(() => pickTarget(TARGETS, 'ZZ'), /no CDP target with id "ZZ"/);
  assert.throws(
    () => pickTarget([{ id: 'BG', type: 'service_worker' }]),
    /no page target on the CDP endpoint/
  );
  assert.throws(
    () => pickTarget([{ id: 'P', type: 'page' }]),
    /has no webSocketDebuggerUrl/
  );
  assert.throws(() => pickTarget({ not: 'array' }), /did not return a target list/);
});

test('shouldSendFrame: drops inside the fps window, keeps at/after it', () => {
  assert.equal(shouldSendFrame(0, Date.now(), 10), true); // first frame always kept
  assert.equal(shouldSendFrame(1000, 1099, 10), false); // 99ms < 100ms → drop
  assert.equal(shouldSendFrame(1000, 1100, 10), true); // exactly 1/fps → keep
  assert.equal(shouldSendFrame(1000, 1199, 5), false); // fps=5 → 200ms window
  assert.equal(shouldSendFrame(1000, 1200, 5), true);
});

test('shouldKeepalive: starved + has frame + ws open → repost', () => {
  assert.equal(shouldKeepalive(0, 20000, 12000, true, true), 'repost');
  assert.equal(shouldKeepalive(5000, 17001, 12000, true, true), 'repost');
});

test('shouldKeepalive: starved + no frame + ws open → screenshot', () => {
  assert.equal(shouldKeepalive(0, 20000, 12000, false, true), 'screenshot');
});

test('shouldKeepalive: not starved → none', () => {
  assert.equal(shouldKeepalive(19000, 20000, 12000, true, true), 'none');
  assert.equal(shouldKeepalive(8000, 20000, 12000, false, true), 'none'); // exactly at threshold
});

test('shouldKeepalive: ws closed → none regardless', () => {
  assert.equal(shouldKeepalive(0, 999999, 12000, true, false), 'none');
  assert.equal(shouldKeepalive(0, 999999, 12000, false, false), 'none');
});

test('decodeFrameData: base64 → Buffer', () => {
  const b64 = Buffer.from('fake-jpeg-bytes').toString('base64');
  const buf = decodeFrameData(b64);
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.toString(), 'fake-jpeg-bytes');
});

test('screencastAckMessage: exact wire shape, no id', () => {
  assert.equal(
    JSON.stringify(screencastAckMessage(7)),
    '{"method":"Page.screencastFrameAck","params":{"sessionId":7}}'
  );
});

test('startScreencastMessage: exact wire shape', () => {
  assert.equal(
    JSON.stringify(startScreencastMessage(2, { quality: 60, maxWidth: 1024, maxHeight: 768 })),
    '{"id":2,"method":"Page.startScreencast","params":{"format":"jpeg","quality":60,"maxWidth":1024,"maxHeight":768}}'
  );
});

test('frameUrl/liveUrl: ingest endpoint shapes', () => {
  const cfg = { viPort: 8787, task: 'vi-9' };
  assert.equal(frameUrl(cfg), 'http://127.0.0.1:8787/api/v1/live/vi-9/frame');
  assert.equal(liveUrl(cfg), 'http://127.0.0.1:8787/api/v1/live/vi-9');
});

test('emulationEnableMessages: empty (touch emulation off; dispatchMouseEvent hangs under it)', () => {
  assert.deepEqual(emulationEnableMessages(), []);
});

test('inputPollUrl: since query + encoded task', () => {
  const cfg = { viPort: 8787, task: 'vi 9' };
  assert.equal(
    inputPollUrl(cfg, 0),
    'http://127.0.0.1:8787/api/v1/live/vi%209/input?since=0'
  );
  assert.equal(
    inputPollUrl(cfg, 42),
    'http://127.0.0.1:8787/api/v1/live/vi%209/input?since=42'
  );
});

test('parseInputPollResponse: object and JSON-string bodies', () => {
  const cmds = [{ seq: 3, type: 'tap', x: 1, y: 2 }];
  assert.deepEqual(parseInputPollResponse({ cmds, maxSeq: 3 }, 0), { cmds, maxSeq: 3 });
  assert.deepEqual(
    parseInputPollResponse('{"cmds":[],"maxSeq":9}', 4),
    { cmds: [], maxSeq: 9 }
  );
});

test('parseInputPollResponse: empty/204/malformed degrade to nothing-new', () => {
  for (const body of ['', null, undefined, 'not-json', 42, '42', '{}']) {
    assert.deepEqual(parseInputPollResponse(body, 7), { cmds: [], maxSeq: 7 });
  }
});

test('parseInputPollResponse: missing maxSeq derives from cmd seqs', () => {
  const cmds = [{ seq: 5 }, { seq: 8 }];
  assert.deepEqual(parseInputPollResponse({ cmds }, 2), { cmds, maxSeq: 8 });
  assert.deepEqual(parseInputPollResponse({ cmds: [] }, 6), { cmds: [], maxSeq: 6 });
});

test('injectCommandMessages: tap → exactly mousePressed(buttons 1) then mouseReleased(buttons 0) via dispatchMouseEvent', () => {
  const { messages } = injectCommandMessages({ type: 'tap', x: 33, y: 44 }, 7);
  assert.deepEqual(messages, [
    { id: 7, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 33, y: 44, button: 'left', buttons: 1, clickCount: 1 } },
    { id: 8, method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseReleased', x: 33, y: 44, button: 'left', buttons: 0, clickCount: 1 } },
  ]);
  for (const m of messages) assert.ok(!('timestamp' in m.params), 'no timestamp key');
});

test('injectCommandMessages: tap → pressed+released, awaits the release', () => {
  const { messages, awaits } = injectCommandMessages({ type: 'tap', x: 10, y: 20 }, 100);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => m.method), [
    'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent',
  ]);
  assert.deepEqual(messages.map((m) => m.params.type), ['mousePressed', 'mouseReleased']);
  assert.deepEqual(messages.map((m) => m.params.x), [10, 10]);
  assert.deepEqual(messages.map((m) => m.params.y), [20, 20]);
  assert.deepEqual(messages.map((m) => m.params.button), ['left', 'left']);
  assert.deepEqual(messages.map((m) => m.params.clickCount), [1, 1]);
  assert.deepEqual(messages.map((m) => m.id), [100, 101]);
  assert.deepEqual(awaits, [{ id: 101, method: 'Input.dispatchMouseEvent' }]);
});

test('injectCommandMessages: doubletap → two tap pairs, clickCount 1 then 2', () => {
  const { messages, awaits } = injectCommandMessages({ type: 'doubletap', x: 5, y: 6 }, 200);
  assert.deepEqual(messages.map((m) => m.params.type), [
    'mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased',
  ]);
  assert.deepEqual(messages.map((m) => m.params.clickCount), [1, 1, 2, 2]);
  assert.deepEqual(messages.map((m) => m.id), [200, 201, 202, 203]);
  assert.deepEqual(awaits, [{ id: 203, method: 'Input.dispatchMouseEvent' }]);
});

test('injectCommandMessages: longpress holds via sleepAfterMs on the press', () => {
  const { messages, awaits } = injectCommandMessages(
    { type: 'longpress', x: 1, y: 2, durationMs: 700 },
    100
  );
  assert.deepEqual(messages.map((m) => m.params.type), ['mousePressed', 'mouseReleased']);
  assert.deepEqual(messages.map((m) => m.method), [
    'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent',
  ]);
  assert.deepEqual(awaits, [
    { id: 100, method: 'Input.dispatchMouseEvent', sleepAfterMs: 700 },
    { id: 101, method: 'Input.dispatchMouseEvent' },
  ]);
});

test('injectCommandMessages: dragstart → mousePressed (buttons 1)', () => {
  const { messages, awaits } = injectCommandMessages({ type: 'dragstart', x: 10, y: 20 }, 100);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].method, 'Input.dispatchMouseEvent');
  assert.equal(messages[0].params.type, 'mousePressed');
  assert.equal(messages[0].params.x, 10);
  assert.equal(messages[0].params.y, 20);
  assert.equal(messages[0].params.button, 'left');
  assert.equal(messages[0].params.buttons, 1);
  assert.equal(messages[0].params.clickCount, 1);
  assert.deepEqual(awaits, [{ id: 100, method: 'Input.dispatchMouseEvent' }]);
});

test('injectCommandMessages: dragmove → mouseMoved (buttons 1) with timeout', () => {
  const { messages, awaits } = injectCommandMessages({ type: 'dragmove', x: 15, y: 25 }, 100);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].method, 'Input.dispatchMouseEvent');
  assert.equal(messages[0].params.type, 'mouseMoved');
  assert.equal(messages[0].params.x, 15);
  assert.equal(messages[0].params.y, 25);
  assert.equal(messages[0].params.button, 'left');
  assert.equal(messages[0].params.buttons, 1);
  assert.deepEqual(awaits, [{ id: 100, method: 'Input.dispatchMouseEvent', timeoutMs: 3000 }]);
});

test('injectCommandMessages: dragend → mouseReleased (buttons 0)', () => {
  const { messages, awaits } = injectCommandMessages({ type: 'dragend', x: 20, y: 30 }, 100);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].method, 'Input.dispatchMouseEvent');
  assert.equal(messages[0].params.type, 'mouseReleased');
  assert.equal(messages[0].params.x, 20);
  assert.equal(messages[0].params.y, 30);
  assert.equal(messages[0].params.button, 'left');
  assert.equal(messages[0].params.buttons, 0);
  assert.equal(messages[0].params.clickCount, 1);
  assert.deepEqual(awaits, [{ id: 100, method: 'Input.dispatchMouseEvent' }]);
});

test('injectCommandMessages: scroll → primary is Input.dispatchMouseEvent mouseWheel with timeout; fallback is Runtime.evaluate', () => {
  const { messages, awaits, fallback } = injectCommandMessages(
    { type: 'scroll', x: 3, y: 4, deltaX: 0, deltaY: -240 },
    100
  );
  // Primary message
  assert.equal(messages.length, 1);
  assert.equal(messages[0].method, 'Input.dispatchMouseEvent');
  assert.equal(messages[0].params.type, 'mouseWheel');
  assert.equal(messages[0].params.x, 3);
  assert.equal(messages[0].params.y, 4);
  assert.equal(messages[0].params.deltaX, 0);
  assert.equal(messages[0].params.deltaY, -240);
  assert.equal(messages[0].params.button, 'none');
  assert.equal(messages[0].params.buttons, 0);
  // Awaits with timeout
  assert.deepEqual(awaits, [{ id: 100, method: 'Input.dispatchMouseEvent', timeoutMs: 3000 }]);
  // Fallback
  assert.ok(fallback, 'fallback must exist');
  assert.equal(fallback.messages.length, 1);
  assert.equal(fallback.messages[0].method, 'Runtime.evaluate');
  assert.ok(fallback.messages[0].params.expression.includes('elementFromPoint(x,y)'));
  assert.ok(fallback.messages[0].params.expression.includes('scrollBy(dx,dy)'));
  assert.ok(fallback.messages[0].params.expression.includes('(3,4,0,-240)'));
  assert.deepEqual(fallback.awaits, [{ id: 101, method: 'Runtime.evaluate' }]);
});

test('injectCommandMessages: pinch → dispatchTouchEvent two-finger', () => {
  const { messages, awaits } = injectCommandMessages(
    { type: 'pinch', x: 9, y: 9, scaleFactor: 1.5 },
    100
  );
  assert.equal(messages.length, 3);
  assert.equal(messages[0].method, 'Input.dispatchTouchEvent');
  assert.equal(messages[0].params.type, 'touchStart');
  assert.equal(messages[0].params.touchPoints.length, 2);
  assert.equal(messages[0].params.touchPoints[0].x, 9 - 20);
  assert.equal(messages[0].params.touchPoints[1].x, 9 + 20);
  assert.equal(messages[1].method, 'Input.dispatchTouchEvent');
  assert.equal(messages[1].params.type, 'touchMove');
  assert.equal(messages[1].params.touchPoints[0].x, 9 - 30);
  assert.equal(messages[1].params.touchPoints[1].x, 9 + 30);
  assert.equal(messages[2].method, 'Input.dispatchTouchEvent');
  assert.equal(messages[2].params.type, 'touchEnd');
  assert.equal(messages[2].params.touchPoints.length, 0);
  assert.deepEqual(awaits, [{ id: 102, method: 'Input.dispatchTouchEvent' }]);
});

test('injectCommandMessages: type → insertText', () => {
  const { messages, awaits } = injectCommandMessages({ type: 'type', text: 'hi there' }, 100);
  assert.deepEqual(messages, [
    { id: 100, method: 'Input.insertText', params: { text: 'hi there' } },
  ]);
  assert.deepEqual(awaits, [{ id: 100, method: 'Input.insertText' }]);
});

test('injectCommandMessages: key → down + char + up for printable, modifier bitmask', () => {
  const { messages, awaits } = injectCommandMessages(
    { type: 'key', key: 'a', code: 'KeyA', modifiers: ['shift'] },
    100
  );
  assert.deepEqual(messages.map((m) => m.params.type), ['rawKeyDown', 'char', 'keyUp']);
  assert.equal(messages[0].params.modifiers, 8); // shift bit
  assert.equal(messages[1].params.text, 'a');
  assert.equal(messages[1].params.key, 'a');
  assert.deepEqual(awaits, [{ id: 102, method: 'Input.dispatchKeyEvent' }]);
});

test('injectCommandMessages: key → no char event for chords and non-printables', () => {
  const ctrlC = injectCommandMessages(
    { type: 'key', key: 'c', code: 'KeyC', modifiers: ['ctrl'] },
    100
  );
  assert.deepEqual(ctrlC.messages.map((m) => m.params.type), ['rawKeyDown', 'keyUp']);
  assert.equal(ctrlC.messages[0].params.modifiers, 2); // ctrl bit

  const enter = injectCommandMessages({ type: 'key', key: 'Enter', code: 'Enter' }, 100);
  assert.deepEqual(enter.messages.map((m) => m.params.type), ['rawKeyDown', 'keyUp']);
});

test('injectCommandMessages: navigate/back/forward/reload', () => {
  assert.deepEqual(injectCommandMessages({ type: 'navigate', url: 'https://x' }, 100).messages, [
    { id: 100, method: 'Page.navigate', params: { url: 'https://x' } },
  ]);
  assert.deepEqual(injectCommandMessages({ type: 'back' }, 100).messages, [
    { id: 100, method: 'Runtime.evaluate', params: { expression: 'history.back()' } },
  ]);
  assert.deepEqual(injectCommandMessages({ type: 'forward' }, 100).messages, [
    { id: 100, method: 'Runtime.evaluate', params: { expression: 'history.forward()' } },
  ]);
  assert.deepEqual(injectCommandMessages({ type: 'reload' }, 100).messages, [
    { id: 100, method: 'Page.reload', params: {} },
  ]);
});

test('injectCommandMessages: unknown/malformed commands map to nothing', () => {
  for (const cmd of [{ type: 'hover' }, {}, { type: 7 }, null, 'tap']) {
    assert.deepEqual(injectCommandMessages(cmd, 100), { messages: [], awaits: [] });
  }
});

// A minimal JPEG whose only meaningful bytes are SOI + an APP0 segment + SOF0.
function fakeJpeg(width, height) {
  const sof = Buffer.alloc(19);
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8;
  sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0)]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

test('jpegDimensions: reads SOF past an APP0 segment; non-JPEG/truncated -> undefined', () => {
  assert.deepEqual(jpegDimensions(fakeJpeg(1267, 655)), { width: 1267, height: 655 });
  assert.equal(jpegDimensions(Buffer.from('not a jpeg at all')), undefined);
  assert.equal(jpegDimensions(fakeJpeg(10, 10).subarray(0, 12)), undefined);
  assert.equal(jpegDimensions(undefined), undefined);
});

test('frameCssScale: CSS viewport (metadata) over JPEG px; unusable input degrades to 1:1', () => {
  // The pre-fix failure: a 1600x900 viewport capped to a 1024x576 JPEG.
  const s = frameCssScale({ deviceWidth: 1600, deviceHeight: 900 }, { width: 1024, height: 576 });
  assert.equal(s.x, 1600 / 1024);
  assert.equal(s.y, 900 / 576);
  assert.deepEqual(frameCssScale({ deviceWidth: 1267.43, deviceHeight: 655.43 }, { width: 1267, height: 655 }).x.toFixed(4), '1.0003');
  for (const bad of [undefined, {}, { deviceWidth: 0, deviceHeight: 5 }, { deviceWidth: 'x', deviceHeight: 5 }]) {
    assert.deepEqual(frameCssScale(bad, { width: 10, height: 10 }), { x: 1, y: 1 });
  }
  assert.deepEqual(frameCssScale({ deviceWidth: 5, deviceHeight: 5 }, undefined), { x: 1, y: 1 });
});

test('scaleInputCommand: point commands scale, scroll deltas scale, others and the input stay untouched', () => {
  const scale = { x: 1.5625, y: 1.5625 };
  const tap = { type: 'tap', x: 640, y: 320 };
  assert.deepEqual(scaleInputCommand(tap, scale), { type: 'tap', x: 1000, y: 500 });
  assert.deepEqual(tap, { type: 'tap', x: 640, y: 320 }, 'input not mutated');
  assert.deepEqual(
    scaleInputCommand({ type: 'scroll', x: 64, y: 32, deltaX: 0, deltaY: 16 }, scale),
    { type: 'scroll', x: 100, y: 50, deltaX: 0, deltaY: 25 });
  assert.deepEqual(scaleInputCommand({ type: 'longpress', x: 64, y: 64, durationMs: 600 }, scale),
    { type: 'longpress', x: 100, y: 100, durationMs: 600 });
  assert.deepEqual(scaleInputCommand({ type: 'key', key: 'Enter' }, scale), { type: 'key', key: 'Enter' });
  assert.deepEqual(scaleInputCommand(tap, { x: 1, y: 1 }), tap);
  // end to end through the injector: the CDP mouse event lands at CSS px
  const { messages } = injectCommandMessages(scaleInputCommand(tap, scale), 7);
  assert.equal(messages[0].params.x, 1000);
  assert.equal(messages[0].params.y, 500);
});

test('readConfigKey: parses a fixture config for the documented keys', () => {
  const env = { PA_HOME: fixturePaHome() };
  assert.equal(readConfigKey('screencast_ingest_token', env), 'cfg-token-456');
  assert.equal(readConfigKey('cdp_port', env), '9333');
});

// 2026-09-24: the live config quotes the token (`screencast_ingest_token: "…"`),
// and the flat scan returned it WITH the quotes — Bearer mismatch, 401 on every
// task-lane frame post. A YAML parser strips matching quotes; so must this.
test('readConfigKey: strips a matching pair of YAML quotes (401 regression)', () => {
  const yaml = ['voice_inbox:', '  screencast_ingest_token: "hex-token-789"', '  port: 8787'].join('\n');
  const env = { PA_HOME: fixturePaHome(yaml) };
  assert.equal(readConfigKey('screencast_ingest_token', env), 'hex-token-789');
  const yamlSingle = ['voice_inbox:', "  screencast_ingest_token: 'hex-token-790'"].join('\n');
  assert.equal(readConfigKey('screencast_ingest_token', { PA_HOME: fixturePaHome(yamlSingle) }), 'hex-token-790');
  // Unbalanced/interior quotes are not YAML quoting — left untouched.
  const yamlOdd = ['voice_inbox:', '  screencast_ingest_token: "hex-token-791'].join('\n');
  assert.equal(readConfigKey('screencast_ingest_token', { PA_HOME: fixturePaHome(yamlOdd) }), '"hex-token-791');
});

test('readConfigKey: undefined for a missing key', () => {
  const env = { PA_HOME: fixturePaHome() };
  assert.equal(readConfigKey('no_such_key', env), undefined);
  // `port` exists in the fixture but is deliberately not a documented key —
  // the flat scan still finds it (it is just a string match); resolveConfig
  // simply never asks for it (spec S4).
  assert.equal(readConfigKey('port', env), '8787');
});

test('readConfigKey: undefined when the config file is missing', () => {
  assert.equal(readConfigKey('cdp_port', { PA_HOME: NO_PA_HOME }), undefined);
});

test('resolveConfig: env token wins over config token', () => {
  const cfg = resolveConfig(
    { task: 'vi-1' },
    { PA_HOME: fixturePaHome(), PA_SCREENCAST_INGEST_TOKEN: 'env-tok' }
  );
  assert.equal(cfg.token, 'env-tok');
});

test('resolveConfig: config fallback for token when env is unset', () => {
  const cfg = resolveConfig({ task: 'vi-1' }, { PA_HOME: fixturePaHome() });
  assert.equal(cfg.token, 'cfg-token-456');
});

test('resolveConfig: missing env AND config token still fatals', () => {
  assert.throws(
    () => resolveConfig({ task: 'vi-1' }, { PA_HOME: NO_PA_HOME }),
    /PA_SCREENCAST_INGEST_TOKEN is not set and ~\/.pa\/config\.yaml has no screencast_ingest_token/
  );
});

test('resolveConfig: config fallback for cdp-port when env is unset', () => {
  const cfg = resolveConfig(
    { task: 'vi-1' },
    { PA_HOME: fixturePaHome(), PA_SCREENCAST_INGEST_TOKEN: 'tok' }
  );
  assert.equal(cfg.cdpPort, 9333); // config cdp_port beats the 9222 default
  assert.equal(cfg.viPort, 8787); // VI port never scans config (spec S4)
});

test('parseArgs: --also-task is repeatable and collects ids in order', () => {
  const a = parseArgs(['--task', 'vi-3', '--also-task', 'vi-2', '--fps', '5', '--also-task', 'vi-1']);
  assert.deepEqual(a['also-task'], ['vi-2', 'vi-1']);
  assert.equal(a.task, 'vi-3');
  assert.equal(a.fps, '5');
  // a bare --also-task (no id) is ignored, never `true`
  assert.equal(parseArgs(['--task', 'vi-3', '--also-task'])['also-task'], undefined);
  // no --also-task -> key absent
  assert.equal(parseArgs(['--task', 'vi-3'])['also-task'], undefined);
});

test('resolveConfig: alsoTasks dedupes, drops the primary task and empties', () => {
  const cfg = resolveConfig(
    { task: 'vi-3', 'also-task': ['vi-2', 'vi-3', 'vi-2', '', 'vi-1'] },
    ENV
  );
  assert.deepEqual(cfg.alsoTasks, ['vi-2', 'vi-1']);
  assert.deepEqual(resolveConfig({ task: 'vi-3' }, ENV).alsoTasks, []);
});

test('inputPollUrl: optional task override targets another task, same port and cursor', () => {
  const cfg = { viPort: 8787, task: 'vi-new' };
  assert.equal(
    inputPollUrl(cfg, 7, 'vi old'),
    'http://127.0.0.1:8787/api/v1/live/vi%20old/input?since=7'
  );
  // default stays the primary task
  assert.equal(inputPollUrl(cfg, 7), 'http://127.0.0.1:8787/api/v1/live/vi-new/input?since=7');
});

// tabFollowDecision tests
const TAB_TARGETS = [
  { id: 'BG', type: 'service_worker', webSocketDebuggerUrl: 'ws://x/bg' },
  { id: 'P1', type: 'page', title: 'newest', webSocketDebuggerUrl: 'ws://x/p1' },
  { id: 'P2', type: 'page', title: 'older', webSocketDebuggerUrl: 'ws://x/p2' },
];

test('tabFollowDecision: pinnedId set → always stay', () => {
  assert.deepEqual(tabFollowDecision(TAB_TARGETS, 'P2', 'pinned-123'), { action: 'stay' });
  assert.deepEqual(tabFollowDecision(TAB_TARGETS, 'P1', 'pinned-123'), { action: 'stay' });
  // even when a different page target is first
  assert.deepEqual(tabFollowDecision(TAB_TARGETS, 'P2', 'pinned-123'), { action: 'stay' });
});

test('tabFollowDecision: current target is the first page target → stay', () => {
  assert.deepEqual(tabFollowDecision(TAB_TARGETS, 'P1', undefined), { action: 'stay' });
});

test('tabFollowDecision: a different page target is first → switch to it', () => {
  const res = tabFollowDecision(TAB_TARGETS, 'P2', undefined);
  assert.equal(res.action, 'switch');
  assert.equal(res.target.id, 'P1');
  assert.equal(res.target.webSocketDebuggerUrl, 'ws://x/p1');
});

test('tabFollowDecision: current id absent from list (tab closed), other pages exist → switch to top page', () => {
  const res = tabFollowDecision(TAB_TARGETS, 'P99', undefined);
  assert.equal(res.action, 'switch');
  assert.equal(res.target.id, 'P1');
});

test('tabFollowDecision: non-page entries (iframe/service_worker) are never picked', () => {
  const mixed = [
    { id: 'IF1', type: 'iframe', webSocketDebuggerUrl: 'ws://x/if1' },
    { id: 'SW1', type: 'service_worker', webSocketDebuggerUrl: 'ws://x/sw1' },
    { id: 'P1', type: 'page', title: 'page', webSocketDebuggerUrl: 'ws://x/p1' },
  ];
  const res = tabFollowDecision(mixed, 'IF1', undefined);
  assert.equal(res.action, 'switch');
  assert.equal(res.target.id, 'P1');
  assert.equal(res.target.type, 'page');
});

test('tabFollowDecision: no page target at all → throws', () => {
  assert.throws(
    () => tabFollowDecision([{ id: 'BG', type: 'service_worker', webSocketDebuggerUrl: 'ws://x/bg' }], 'x', undefined),
    /no page target on the CDP endpoint/
  );
  assert.throws(
    () => tabFollowDecision([], 'x', undefined),
    /no page target on the CDP endpoint/
  );
  assert.throws(
    () => tabFollowDecision({ not: 'array' }, 'x', undefined),
    /did not return a target list/
  );
});

test('resolveConfig: targetId and token in member mode with also-task and target-id (SB1)', () => {
  const M = {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_VOICE_INBOX_TASK_IDS: 'vi-9a9a9a9a9a9a,vi-9b9b9b9b9b9b',
    PA_SCREENCAST_INGEST_TOKEN: 'tok',
    PA_HOME: fixturePaHome(),
  };
  const cfg = resolveConfig(
    { task: 'vi-9a9a9a9a9a9a', 'target-id': 'HER1', 'also-task': ['vi-9b9b9b9b9b9b'] },
    M
  );
  assert.equal(cfg.targetId, 'HER1');
  assert.equal(cfg.token, 'cfg-token-456'); // member reads config key, not env
});

test('resolveConfig: missing target-id in member mode throws refusal (SB2)', () => {
  const M = {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_VOICE_INBOX_TASK_IDS: 'vi-9a9a9a9a9a9a',
    PA_SCREENCAST_INGEST_TOKEN: 'tok',
    PA_HOME: fixturePaHome(),
  };
  assert.throws(() => resolveConfig({ task: 'vi-9a9a9a9a9a9a' }, M), /That isn't available from this account./);
});

test('resolveConfig: primary task not in her ids in member mode throws refusal (SB3)', () => {
  const M = {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_VOICE_INBOX_TASK_IDS: 'vi-9a9a9a9a9a9a',
    PA_SCREENCAST_INGEST_TOKEN: 'tok',
    PA_HOME: fixturePaHome(),
  };
  assert.throws(
    () => resolveConfig({ task: 'vi-abababababab', 'target-id': 'HER1' }, M),
    /That isn't available from this account./
  );
});

test('resolveConfig: also-task with wrong also-task in member mode throws refusal (SB4)', () => {
  const M = {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_VOICE_INBOX_TASK_IDS: 'vi-9a9a9a9a9a9a,vi-9b9b9b9b9b9b',
    PA_SCREENCAST_INGEST_TOKEN: 'tok',
    PA_HOME: fixturePaHome(),
  };
  assert.throws(
    () => resolveConfig({ task: 'vi-9a9a9a9a9a9a', 'target-id': 'HER1', 'also-task': ['vi-abababababab'] }, M),
    /That isn't available from this account./
  );
});

test('resolveConfig: operator mode unchanged (SB5)', () => {
  const M = {
    PA_SCREENCAST_INGEST_TOKEN: 'tok',
    PA_BROWSER_CDP_PORT: '9222',
    PA_HOME: fixturePaHome(),
  };
  const cfg = resolveConfig({ task: 'vi-abababababab' }, M);
  assert.equal(cfg.token, 'tok');
  assert.equal(cfg.targetId, undefined);
});

// Can-fail NC-D1 (in-test negative control, REQUIRED)
test('resolveConfig: member refusal is not from argument parsing (NC-D1)', () => {
  const M = {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_VOICE_INBOX_TASK_IDS: 'vi-9a9a9a9a9a9a',
    PA_SCREENCAST_INGEST_TOKEN: 'tok',
    PA_HOME: fixturePaHome(),
  };
  // The refusal MUST come from the member branch; without the role flag it should not throw
  assert.doesNotThrow(() => resolveConfig({ task: 'vi-9a9a9a9a9a9a' }, {
    PA_SCREENCAST_INGEST_TOKEN: 'tok',
    PA_HOME: fixturePaHome(),
  }));
});


// Fix 1 (2026-11-30): the member bridge POSTs the operator's ingest token to
// 127.0.0.1:<viPort>; a member-supplied port flag would redirect it.
const MEMBER_OK = () => ({
  PA_WORKER_TENANT_ROLE: 'member',
  PA_VOICE_INBOX_TASK_IDS: 'vi-9a9a9a9a9a9a',
  PA_HOME: fixturePaHome(),
});
const MEMBER_ARGS = { task: 'vi-9a9a9a9a9a9a', 'target-id': 'HER1' };

test('resolveConfig: member --vi-port is refused exactly (token-theft guard)', () => {
  assert.throws(
    () => resolveConfig({ ...MEMBER_ARGS, 'vi-port': '9999' }, MEMBER_OK()),
    (e) => e.message === MEMBER_BRIDGE_REFUSAL
  );
});

test('resolveConfig: member --cdp-port is refused exactly', () => {
  assert.throws(
    () => resolveConfig({ ...MEMBER_ARGS, 'cdp-port': '9999' }, MEMBER_OK()),
    (e) => e.message === MEMBER_BRIDGE_REFUSAL
  );
});

test('resolveConfig: operator --vi-port still resolves; member without port flags resolves', () => {
  const op = resolveConfig(
    { task: 'vi-1', 'vi-port': '9999' },
    { PA_SCREENCAST_INGEST_TOKEN: 'tok', PA_HOME: fixturePaHome() }
  );
  assert.equal(op.viPort, 9999);
  const m = resolveConfig(MEMBER_ARGS, MEMBER_OK());
  assert.equal(m.viPort, 8787);
});

// Fix 1b (2026-11-30): env ports are member-controllable (quote-splitting beats a
// command-text fence), so member mode ignores them.
test("resolveConfig: member ignores env VOICE_INBOX_PORT (token-theft guard)", () => {
  const m = resolveConfig(MEMBER_ARGS, { ...MEMBER_OK(), VOICE_INBOX_PORT: "48123" });
  assert.equal(m.viPort, 8787);
});

test("resolveConfig: member ignores env PA_BROWSER_CDP_PORT", () => {
  const m = resolveConfig(MEMBER_ARGS, { ...MEMBER_OK(), PA_BROWSER_CDP_PORT: "9999" });
  assert.notEqual(m.cdpPort, 9999);
  assert.equal(m.cdpPort, resolveConfig(MEMBER_ARGS, MEMBER_OK()).cdpPort);
});

test("resolveConfig: operator still honours env VOICE_INBOX_PORT", () => {
  const op = resolveConfig(
    { task: "vi-1" },
    { PA_SCREENCAST_INGEST_TOKEN: "tok", PA_HOME: fixturePaHome(), VOICE_INBOX_PORT: "48123" }
  );
  assert.equal(op.viPort, 48123);
});

// ---- Member request fence (2026-12-01): redirect/link targets ----
const lk = (map) => async (host) => {
  if (!(host in map)) throw new Error('ENOTFOUND');
  return map[host].map((address) => ({ address }));
};
const LOOKUP = lk({
  '127.0.0.1.nip.io': ['127.0.0.1'],
  'example.com': ['93.184.215.14'],
  'mixed.example': ['93.184.215.14', '10.0.0.5'],
  'v6.example': ['::1'],
});

test('memberRequestAllowed: redirect targets into local services are blocked', async () => {
  for (const url of [
    'http://127.0.0.1:9222/json/list',
    'http://127.0.0.1:8787/api/v1/x',
    'http://127.0.0.1.nip.io/',
    'http://mixed.example/',
    'http://v6.example/',
    'http://printer.lan/',
    'http://svc.internal/',
    'http://router.home.arpa/',
    'http://[::7f00:1]/',
    'http://[::127.0.0.1]/',
    'http://[fec0::1]/',
    'http://localhost../',
    'http://localhost:9222/',
    'http://[::ffff:7f00:1]/',
    'http://100.64.0.1/',
    'file:///C:/Windows/win.ini',
    'chrome://version',
    'data:text/html,x',
    'not a url',
  ]) {
    assert.equal(await memberRequestAllowed(url, LOOKUP), false, url);
  }
});

test('memberRequestAllowed: public hosts allowed; DNS failure allowed', async () => {
  assert.equal(await memberRequestAllowed('https://example.com/a?b=1', LOOKUP), true);
  assert.equal(await memberRequestAllowed('http://[2606:4700::1111]/', LOOKUP), true);
  assert.equal(await memberRequestAllowed('https://no-such-host.example/', LOOKUP), true);
});

function fakeSession(member, lookupFn) {
  const sent = [];
  let id = 10000;
  const icp = createRequestInterceptor({ member, send: (m) => sent.push(m), nextId: () => id++, lookupFn });
  return { sent, icp };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test('interceptor: member mode enables Fetch for Document and fails a paused loopback request', async () => {
  const { sent, icp } = fakeSession(true, LOOKUP);
  icp.enable();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'Fetch.enable');
  assert.deepEqual(sent[0].params.patterns, [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }]);
  assert.equal(icp.enableId, sent[0].id);
  assert.equal(icp.onMessage({ method: 'Fetch.requestPaused', params: { requestId: 'R1', request: { url: 'http://127.0.0.1:9222/json/list' } } }), true);
  assert.equal(icp.onMessage({ method: 'Fetch.requestPaused', params: { requestId: 'R2', request: { url: 'https://example.com/' } } }), true);
  await settle();
  const r1 = sent.find((m) => m.params && m.params.requestId === 'R1');
  const r2 = sent.find((m) => m.params && m.params.requestId === 'R2');
  assert.equal(r1.method, 'Fetch.failRequest');
  assert.equal(r1.params.errorReason, 'BlockedByClient');
  assert.equal(r2.method, 'Fetch.continueRequest');
  assert.equal(icp.onMessage({ method: 'Page.screencastFrame', params: {} }), false);
});

test('interceptor: an internal error fails closed', async () => {
  const { sent, icp } = fakeSession(true, async () => { throw new Error('boom'); });
  icp.onMessage({ method: 'Fetch.requestPaused', params: { requestId: 'R3', request: { url: 'https://example.com/' } } });
  await settle();
  // lookup failure is "allow" by design; a malformed paused event (no request) must fail closed
  icp.onMessage({ method: 'Fetch.requestPaused', params: { requestId: 'R4' } });
  await settle();
  assert.equal(sent.find((m) => m.params.requestId === 'R4').method, 'Fetch.failRequest');
});

test('interceptor: operator mode sends nothing and ignores paused events', async () => {
  const { sent, icp } = fakeSession(false, LOOKUP);
  icp.enable();
  assert.equal(icp.onMessage({ method: 'Fetch.requestPaused', params: { requestId: 'R5', request: { url: 'http://127.0.0.1/' } } }), false);
  await settle();
  assert.deepEqual(sent, []);
});

test('resolveConfig: member flag is exposed (drives the fence)', () => {
  const env = { PA_HOME: fixturePaHome(), PA_WORKER_TENANT_ROLE: 'member', PA_VOICE_INBOX_TASK_IDS: 't1' };
  assert.equal(resolveConfig({ task: 't1', 'target-id': 'T1' }, env).member, true);
  assert.equal(resolveConfig({ task: 'vi-1' }, ENV).member, false);
});

// WP-C (AI-246): readVoiceInboxPort block-scoped port reading from config.yaml
const BP1_HOME = fixturePaHome('voice_inbox:\n  port: 8797\n  screencast_ingest_token: cfg-token-456\nbrowser:\n  cdp_port: 9223\n');

test('BP1: readVoiceInboxPort reads port inside voice_inbox block', () => {
  assert.equal(readVoiceInboxPort({ PA_HOME: BP1_HOME }), '8797');
});

test('BP2: resolveConfig.viPort reads port from voice_inbox block', () => {
  const env = { PA_SCREENCAST_INGEST_TOKEN: 'tok', PA_HOME: BP1_HOME };
  assert.equal(resolveConfig({ task: 'vi-1' }, env).viPort, 8797);
});

test('BP3: env VOICE_INBOX_PORT wins over readVoiceInboxPort', () => {
  const env = { PA_SCREENCAST_INGEST_TOKEN: 'tok', PA_HOME: BP1_HOME, VOICE_INBOX_PORT: '9999' };
  assert.equal(resolveConfig({ task: 'vi-1' }, env).viPort, 9999);
});

const BP4_HOME = fixturePaHome('mail_intake:\n  port: 8790\nvoice_inbox:\n  inbox_topic: "0_0"\n');

test('BP4: readVoiceInboxPort undefined when port: is outside voice_inbox block', () => {
  assert.equal(readVoiceInboxPort({ PA_HOME: BP4_HOME }), undefined);
});

test('BP4b: resolveConfig.viPort falls back to default 8787 when port outside block', () => {
  const env = { PA_SCREENCAST_INGEST_TOKEN: 'tok', PA_HOME: BP4_HOME };
  assert.equal(resolveConfig({ task: 'vi-1' }, env).viPort, 8787);
});

const BP5_HOME = fixturePaHome('voice_inbox:\n  port: 8797\n  screencast_ingest_token: cfg-token-456\nbrowser:\n  cdp_port: 9223\n');

test('BP5: member mode ignores readVoiceInboxPort, viPort falls back to 8787', () => {
  const env = {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_SCREENCAST_INGEST_TOKEN: 'tok',
    PA_HOME: BP5_HOME,
    PA_VOICE_INBOX_TASK_IDS: 'vi-1',
  };
  assert.equal(resolveConfig({ task: 'vi-1', 'target-id': 'HER1' }, env).viPort, 8787);
});
