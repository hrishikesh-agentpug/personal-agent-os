// Real-Chrome E2E for the live-drag path (wp-drag).
//
// Proves what the operator actually needs: a drag gesture on the phone
// reaches the REMOTE page — a puzzle-style slider handle inside a
// CROSS-SITE iframe that uses pointer events with setPointerCapture (the
// Proton verification-dialog case). The drag commands are produced by the
// REAL bridge mapping (injectCommandMessages / injectOneCommand) and
// delivered over CDP to a real Chrome — no mocks, no jsdom.
//
// The frame lives on http://localhost:<port>/ while the main page is
// http://127.0.0.1:<port>/ — different SITES, so Chrome process-isolates
// it (OOPIF). The frame REPORTS its handle position and pointer-event log
// to ITS OWN server via navigator.sendBeacon; the parent cannot read a
// cross-origin frame, so every assertion rides the beacon.
//
// Zero-dep: node:test + node:http + the Node 22 global WebSocket.
// Chrome runs headless on a PER-RUN ephemeral CDP port with its own temp
// user-data-dir and is stopped by PID afterwards; the operator's Chrome on
// 9222 is never touched. PA_DRAG_E2E_CDP_PORT pins the port for debugging.
//
//   node --test scripts/screencast_drag_e2e.test.mjs
//   PA_BRIDGE_PATH=<copy> … — can-fail variant against a neutered bridge.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  Cdp,
  startChrome,
  cleanupChrome,
  listen,
  ensurePortFree,
  pickFreePort,
  assertChromeIsOurs,
  reapStaleTestChromes,
  waitForCdpTarget,
  waitFor,
  makeIo,
} from './e2e_chrome_helper.mjs';

const bridgePath = process.env.PA_BRIDGE_PATH
  ? pathToFileURL(process.env.PA_BRIDGE_PATH).href
  : new URL('./screencast_bridge.mjs', import.meta.url).href;
const { injectCommandMessages, injectOneCommand } = await import(bridgePath);

// Per-run ephemeral port — a zombie from a crashed run can never collide.
// PA_DRAG_E2E_CDP_PORT stays as a debugging pin.
const CDP_PORT = process.env.PA_DRAG_E2E_CDP_PORT
  ? Number(process.env.PA_DRAG_E2E_CDP_PORT)
  : await pickFreePort();
console.error(`[drag-e2e] CDP port: ${CDP_PORT}`);

// --- the puzzle-slider frame ------------------------------------------------
// The track/handle geometry is fixed by this markup; the beacon also reports
// the measured rects, so the test computes target points from BOTH and they
// must agree. Pointer AND mouse listeners: the bridge sends real mouse
// events, Chrome synthesizes pointer events from them — a widget using
// either family must work (both wired, like production pages).

const FRAME_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>live drag — frame site</title>
<style>
  html,body { margin:0; padding:0; height:100%; font:14px system-ui; background:#e6ffe6; }
  #track {
    position:fixed; top:50px; left:50px; width:400px; height:60px;
    background:#ddd; border:2px solid #999; border-radius:8px;
    touch-action:none; user-select:none;
  }
  #handle {
    position:absolute; top:50%; left:0; width:50px; height:50px; margin-top:-25px;
    background:#337ab7; border:2px solid #235a8f; border-radius:6px;
    cursor:grab; touch-action:none;
  }
  #handle.dragging { cursor:grabbing; background:#235a8f; }
  #target-slot {
    position:absolute; top:50%; right:0; width:60px; height:50px; margin-top:-25px; margin-right:5px;
    background:repeating-linear-gradient(45deg,#6b6,#6b6 10px,#9e9 10px,#9e9 20px);
    border:2px dashed #393; border-radius:6px; pointer-events:none;
  }
</style></head>
<body>
  <div id="track">
    <div id="target-slot" title="target"></div>
    <div id="handle" title="drag handle"></div>
  </div>
  <script>
    const handle = document.getElementById('handle');
    const track = document.getElementById('track');
    const eventLog = [];
    let isDragging = false;
    let startX = 0;

    function logEvent(type, e) {
      eventLog.push({
        type,
        clientX: Math.round(e.clientX * 10) / 10,
        clientY: Math.round(e.clientY * 10) / 10,
        buttons: e.buttons,
      });
    }

    function report() {
      const hRect = handle.getBoundingClientRect();
      const tRect = track.getBoundingClientRect();
      const span = tRect.width - hRect.width;
      try {
        navigator.sendBeacon('/drag-report', JSON.stringify({
          progress: span > 0 ? Math.max(0, Math.min(1, (hRect.left - tRect.left) / span)) : 0,
          left: hRect.left - tRect.left,
          span,
          trackWidth: tRect.width,
          handleWidth: hRect.width,
          log: eventLog.slice(-100),
          isDragging,
        }));
      } catch (e) { /* ignore */ }
    }

    function onDown(e) {
      if (e.button !== 0 && e.buttons !== 1) return; // left button only
      if (isDragging) return; // pointerdown + compat mousedown both fire — first wins
      isDragging = true;
      startX = e.clientX - handle.getBoundingClientRect().left;
      if (e.pointerId !== undefined) {
        try { handle.setPointerCapture(e.pointerId); } catch (err) { /* best effort */ }
      }
      handle.classList.add('dragging');
      logEvent('down', e);
      report();
    }

    function onMove(e) {
      if (!isDragging) return;
      const tRect = track.getBoundingClientRect();
      const hRect = handle.getBoundingClientRect();
      let newLeft = e.clientX - tRect.left - startX;
      newLeft = Math.max(0, Math.min(tRect.width - hRect.width, newLeft));
      handle.style.left = newLeft + 'px';
      logEvent('move', e);
      report();
    }

    function onUp(e) {
      if (!isDragging) return;
      if (e.pointerId !== undefined) {
        try { handle.releasePointerCapture(e.pointerId); } catch (err) { /* best effort */ }
      }
      handle.classList.remove('dragging');
      isDragging = false;
      logEvent('up', e);
      report();
    }

    // Pointer events (primary — Chrome synthesizes them for real mouse input)
    handle.addEventListener('pointerdown', onDown);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);

    // Compat mouse events — real pages listen to these too
    handle.addEventListener('mousedown', onDown);
    handle.addEventListener('mousemove', onMove);
    handle.addEventListener('mouseup', onUp);

    report(); // initial beacon: progress 0, empty log, isDragging false
  </script>
</body></html>`;

function buildMainPage(framePort) {
  // Built AFTER the frame port is known — never a module constant.
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>live drag — main site</title>
<style>
  html,body { margin:0; padding:0; height:100%; font:14px system-ui; background:#f7f7f7; }
  #xframe { position:fixed; top:50px; left:50px; width:520px; height:300px; border:1px solid #6a9; }
</style></head>
<body>
  <iframe id="xframe" src="http://localhost:${framePort}/frame.html"></iframe>
  <h1>main site (drag happens in the cross-site iframe)</h1>
</body></html>`;
}

async function startServers() {
  const frameState = { lastReport: null, reports: 0 };

  // Frame server first: its port must be known before the main page string
  // is built. Bound on '::' so localhost reaches it over v6 and v4.
  const frame = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/drag-report' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        try {
          frameState.lastReport = JSON.parse(body);
        } catch { /* ignore */ }
        frameState.reports++;
        res.writeHead(204).end();
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(FRAME_PAGE);
  });
  const framePort = await listen(frame, '::');

  const MAIN_PAGE = buildMainPage(framePort);
  const main = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(MAIN_PAGE);
  });
  const mainPort = await listen(main, '127.0.0.1');

  return { main, frame, mainPort, framePort, frameState };
}

// --- harness ----------------------------------------------------------------

const ctx = { chrome: null, servers: null, cdp: null };
let frameReloadSeq = 0;

// Frame-internal layout constants — fixed by FRAME_PAGE markup above.
// Track: position fixed (50,50), width 400 + 2px border each side.
// Handle: absolute left:0 inside the track padding box, 50px wide.
const F = {
  trackLeft: 50,
  trackTop: 50,
  trackBorder: 2,
  trackMidY: 80, // 50 + 60/2
};

async function evalJs(expr) {
  const r = await ctx.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
  if (r && r.exceptionDetails) throw new Error(`evaluate failed: ${expr}`);
  return r && r.result ? r.result.value : undefined;
}

// Where the iframe sits on the main page (read live — the only translation
// the test needs; everything else is frame-internal constants).
async function iframeOffset() {
  const p = await evalJs(
    '(() => { const r = document.getElementById("xframe").getBoundingClientRect(); return { left: r.left, top: r.top }; })()'
  );
  return p;
}

// A frame-internal point translated into main-page coordinates (what the
// phone's finger coordinates become).
async function framePoint(xFrame, yFrame) {
  const o = await iframeOffset();
  return { x: o.left + xFrame, y: o.top + yFrame };
}

// The handle's reported position: beacon.left = hRect.left - tRect.left.
// style.left sits inside the track padding box, i.e. style.left = beacon.left - trackBorder.
// pointerdown startX = clientX - hRect.left (grab offset inside the handle).
// For a pointer at frame-x P: newLeft = P - tRect.left(=52) - startX.

const lastReport = () => ctx.servers.frameState.lastReport;

async function resetDrag() {
  const { frameState, framePort } = ctx.servers;
  const baseline = frameState.reports;
  await evalJs(
    `document.getElementById("xframe").src = "http://localhost:${framePort}/frame.html?r=${++frameReloadSeq}"`
  );
  // Fresh frame → fresh initial beacon (progress 0, empty log, not dragging).
  await waitFor(
    () =>
      frameState.reports > baseline &&
      frameState.lastReport &&
      frameState.lastReport.progress < 0.05 &&
      frameState.lastReport.isDragging === false,
    10000,
    'fresh frame drag report'
  );
}

/** Runs a sequence of drag commands through the REAL bridge mapping. */
async function injectDragSequence(steps, settleMs = 60) {
  const results = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const res = await injectOneCommand(
      { type: step.type, x: step.x, y: step.y },
      makeIo(ctx.cdp),
      100 + i * 10
    );
    results.push(res);
    await new Promise((r) => setTimeout(r, settleMs));
  }
  return results;
}

// A full drag: press on the handle, burst of moves to `targetLeft` (the
// beacon-reported hRect.left - tRect.left), release. Coordinates derived
// from the frame's own reported geometry.
async function buildDragSteps(targetLeft) {
  const start = await framePoint(F.trackLeft + F.trackBorder + 20, F.trackMidY); // inside handle
  const span = lastReport().span;
  // pointer x that lands newLeft = targetLeft - trackBorder:
  // e.clientX(frame) = tRect.left(52) + newLeft + startX(20)
  const endFrameX = F.trackLeft + F.trackBorder + (targetLeft - F.trackBorder) + 20;
  const end = await framePoint(endFrameX, F.trackMidY);
  const steps = [{ type: 'dragstart', x: start.x, y: start.y }];
  const N = 10;
  for (let i = 1; i <= N; i++) {
    const t = i / N;
    steps.push({
      type: 'dragmove',
      x: start.x + (end.x - start.x) * t,
      y: start.y + (end.y - start.y) * t,
    });
  }
  steps.push({ type: 'dragend', x: end.x, y: end.y });
  return { steps, span };
}

async function waitForReport(cond, label, timeoutMs = 5000) {
  const { frameState } = ctx.servers;
  await waitFor(() => frameState.lastReport && cond(frameState.lastReport), timeoutMs, label);
}

before(async () => {
  // Reap leftovers of earlier crashed runs before touching the port.
  const reaped = await reapStaleTestChromes();
  if (reaped.killed.length || reaped.removedProfiles.length) {
    console.error(
      `[drag-e2e] reaped ${reaped.killed.length} stale chrome pid(s), ` +
        `${reaped.removedProfiles.length} stale profile(s)`
    );
  }
  await ensurePortFree(CDP_PORT);
  ctx.servers = await startServers();
  ctx.chrome = await startChrome({ port: CDP_PORT, profilePrefix: 'wp-drag-chrome-' });
  const page = await waitForCdpTarget(
    CDP_PORT,
    (t) => t && t.type === 'page' && t.webSocketDebuggerUrl
  );
  // A target answering does not prove OUR chrome bound the port — verify the
  // profile's DevToolsActivePort before ever connecting.
  await assertChromeIsOurs(ctx.chrome, CDP_PORT);
  ctx.cdp = await Cdp.connect(page.webSocketDebuggerUrl);
  await ctx.cdp.send('Page.enable');
  await ctx.cdp.send('Runtime.enable', {}, 20000);
  await ctx.cdp.send(
    'Page.navigate',
    { url: `http://127.0.0.1:${ctx.servers.mainPort}/page.html` },
    20000
  );

  // The frame announces itself by beaconing — cross-site means the parent
  // cannot ask, the frame must say so itself.
  await waitFor(() => ctx.servers.frameState.lastReport !== null, 20000, 'first frame drag report');

  // Assert the iframe is CROSS-SITE, two independent signals:
  // (1) the parent cannot read contentWindow.document (SecurityError), and
  // (2) Chrome process-isolates it — the localhost document appears as its
  //     own target (type 'iframe' for OOPIFs).
  const cdVal = await ctx.cdp.send('Runtime.evaluate', {
    expression: 'document.getElementById("xframe").contentWindow.document',
    returnByValue: true,
  });
  assert.ok(
    cdVal && cdVal.exceptionDetails && cdVal.exceptionDetails.exception,
    'accessing cross-origin contentWindow.document must throw a SecurityError'
  );
  const frameTarget = await waitForCdpTarget(
    CDP_PORT,
    (t) => t && t.url && t.url.startsWith('http://localhost:'),
    15000
  );
  assert.ok(frameTarget, 'the localhost frame must appear as its own (process-isolated) target');

  await resetDrag();
});

after(async () => {
  if (ctx.cdp) ctx.cdp.close();
  await cleanupChrome(ctx.chrome, CDP_PORT); // kill + profile rm, idempotent
  if (ctx.servers) {
    await new Promise((r) => ctx.servers.main.close(r));
    await new Promise((r) => ctx.servers.frame.close(r));
  }
});

test('wp-drag: dragstart + dragmove burst + dragend moves the handle to >=90% of the track', async () => {
  await resetDrag();
  const rep = lastReport();
  const targetLeft = 0.93 * (rep.trackWidth - rep.handleWidth); // land at ~93%
  const { steps } = await buildDragSteps(targetLeft);

  const results = await injectDragSequence(steps);
  for (const r of results) {
    assert.ok(r.ok, `each drag command must inject cleanly (got error=${r.error})`);
  }

  await waitForReport(
    (r) => r.isDragging === false && r.log.some((e) => e.type === 'up'),
    'final report with up event'
  );
  const finalState = lastReport();
  assert.ok(
    finalState.progress >= 0.9,
    `handle must reach >= 90% of the track (progress=${finalState.progress.toFixed(3)})`
  );

  const log = finalState.log;
  assert.ok(log.length >= 3, 'must have at least down, move(s), up');
  // down before every move: the first logged event must be 'down' and no
  // 'move' may precede it.
  const firstDown = log.findIndex((e) => e.type === 'down');
  const firstMove = log.findIndex((e) => e.type === 'move');
  assert.ok(firstDown === 0, `first event must be down (log[0].type=${log[0].type})`);
  assert.ok(firstMove > firstDown, 'every move must follow a down');
  assert.equal(log[firstDown].buttons, 1, 'down must carry buttons=1');
  const moves = log.filter((e) => e.type === 'move');
  assert.ok(moves.length >= 1, 'must have at least one move');
  for (const m of moves) {
    assert.equal(m.buttons, 1, `move must carry buttons=1 (got ${m.buttons})`);
  }
  assert.equal(log[log.length - 1].type, 'up', 'last event must be up');
});

test('wp-drag: hold case — dragstart + dragmove without dragend leaves the button pressed; a final dragend produces up', async () => {
  await resetDrag();
  const rep = lastReport();
  const midLeft = 0.5 * (rep.trackWidth - rep.handleWidth);

  // Phase 1: press + moves, NO release.
  const start = await framePoint(F.trackLeft + F.trackBorder + 20, F.trackMidY);
  const endFrameX = F.trackLeft + F.trackBorder + (midLeft - F.trackBorder) + 20;
  const end = await framePoint(endFrameX, F.trackMidY);
  await injectDragSequence([
    { type: 'dragstart', x: start.x, y: start.y },
    { type: 'dragmove', x: end.x, y: end.y },
    { type: 'dragmove', x: end.x + 5, y: end.y },
  ]);

  await waitForReport((r) => r.isDragging === true, 'report while button still held');
  let state = lastReport();
  assert.ok(state.isDragging === true, 'the frame must still see the button pressed (no up)');
  assert.ok(
    state.progress > 0.3 && state.progress < 0.7,
    `handle should sit near mid-track (progress=${state.progress.toFixed(3)})`
  );
  const hasDown = state.log.some((e) => e.type === 'down');
  const hasUp = state.log.some((e) => e.type === 'up');
  assert.ok(hasDown, 'phase 1 log must contain down');
  assert.ok(!hasUp, 'phase 1 log must NOT contain up — the button is still held');

  // Phase 2: the release arrives — the frame sees up.
  await injectDragSequence([{ type: 'dragend', x: end.x + 5, y: end.y }]);
  await waitForReport((r) => r.isDragging === false, 'report after release');
  state = lastReport();
  assert.ok(state.isDragging === false, 'the frame must see the button released');
  assert.ok(
    state.log.some((e) => e.type === 'up'),
    'the dragend must have produced an up event in the frame'
  );
});

test('wp-drag: negative control — dragmove + dragend WITHOUT dragstart must not move the handle', async () => {
  await resetDrag();
  const rep = lastReport();
  const targetLeft = 0.93 * (rep.trackWidth - rep.handleWidth);

  // Same endpoints as the passing drag, but the press is missing — the
  // frame's own handlers gate movement on pointerdown, so the handle must
  // stay put. Proves the positive assertions are not vacuous.
  const start = await framePoint(F.trackLeft + F.trackBorder + 20, F.trackMidY);
  const endFrameX = F.trackLeft + F.trackBorder + (targetLeft - F.trackBorder) + 20;
  const end = await framePoint(endFrameX, F.trackMidY);
  await injectDragSequence([
    { type: 'dragmove', x: start.x + 40, y: start.y },
    { type: 'dragmove', x: end.x, y: end.y },
    { type: 'dragend', x: end.x, y: end.y },
  ]);

  // Let any (wrongly accepted) events settle, then read the beacon state.
  await new Promise((r) => setTimeout(r, 500));
  const state = lastReport();
  assert.ok(state, 'must have frame state');
  assert.ok(
    state.progress < 0.1,
    `handle must NOT move without dragstart (progress=${state.progress.toFixed(3)}, expected <0.1)`
  );
  assert.ok(
    !state.log.some((e) => e.type === 'down') || state.isDragging === false,
    'no open drag may be left behind by a sequence that never pressed'
  );
});

test('wp-drag: the drag commands are real mouse events at the operator point', () => {
  const s = injectCommandMessages({ type: 'dragstart', x: 100, y: 200 }, 100);
  const pressed = s.messages.find(
    (m) => m.method === 'Input.dispatchMouseEvent' && m.params.type === 'mousePressed'
  );
  assert.ok(pressed, 'dragstart must dispatch mousePressed');
  assert.equal(pressed.params.x, 100);
  assert.equal(pressed.params.y, 200);
  assert.equal(pressed.params.buttons, 1);
  assert.equal(pressed.params.clickCount, 1);
  assert.ok(
    s.awaits.some((a) => a.id === pressed.id),
    'the press must be awaited'
  );

  const m = injectCommandMessages({ type: 'dragmove', x: 150, y: 200 }, 200);
  const moved = m.messages.find(
    (x) => x.method === 'Input.dispatchMouseEvent' && x.params.type === 'mouseMoved'
  );
  assert.ok(moved, 'dragmove must dispatch mouseMoved');
  assert.equal(moved.params.x, 150);
  assert.equal(moved.params.buttons, 1);

  const e = injectCommandMessages({ type: 'dragend', x: 200, y: 200 }, 300);
  const released = e.messages.find(
    (x) => x.method === 'Input.dispatchMouseEvent' && x.params.type === 'mouseReleased'
  );
  assert.ok(released, 'dragend must dispatch mouseReleased');
  assert.equal(released.params.buttons, 0);
  assert.equal(released.params.clickCount, 1);
});
