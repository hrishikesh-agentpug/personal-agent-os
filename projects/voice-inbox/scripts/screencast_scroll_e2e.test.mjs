// Real-Chrome E2E for the live-scroll path (wp-scroll).
//
// Proves what the operator actually needs: a one-finger scroll on the phone
// reaches the REMOTE page — the window, a same-origin overflow container and
// the content of a CROSS-SITE iframe (Proton's verification dialog is an
// iframe on another site). The scroll command is produced by the REAL
// bridge mapping (injectCommandMessages / injectOneCommand) and delivered
// over CDP to a real Chrome — no mocks, no jsdom.
//
// The frame lives on http://localhost:<port>/ while the main page is
// http://127.0.0.1:<port>/ — different SITES, so Chrome process-isolates
// it (OOPIF). The frame reports its own scroll position to ITS OWN server
// via navigator.sendBeacon; the parent cannot read a cross-origin frame.
//
// Zero-dep: node:test + node:http + the Node 22 global WebSocket.
// Chrome runs headless on a PER-RUN ephemeral CDP port with its own temp
// user-data-dir and is stopped by PID afterwards; the operator's Chrome on
// 9222 is never touched. PA_SCROLL_E2E_CDP_PORT pins the port for debugging.
//
//   node --test scripts/screencast_scroll_e2e.test.mjs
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
// PA_SCROLL_E2E_CDP_PORT stays as a debugging pin.
const CDP_PORT = process.env.PA_SCROLL_E2E_CDP_PORT
  ? Number(process.env.PA_SCROLL_E2E_CDP_PORT)
  : await pickFreePort();
console.error(`[scroll-e2e] CDP port: ${CDP_PORT}`);

// --- the two sites ----------------------------------------------------------

const FRAME_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>live scroll — frame site</title>
<style>
  html,body { margin:0; padding:0; }
  body { height:3000px; background:#e6ffe6; font:14px system-ui; }
</style></head>
<body>
  <h1>cross-site frame body</h1>
  <script>
    function report() {
      try {
        navigator.sendBeacon('/report?y=' + Math.round(window.scrollY));
      } catch (e) { /* ignore */ }
    }
    window.addEventListener('scroll', report, { passive: true });
    window.addEventListener('load', report);
    report();
  </script>
</body></html>`;

function buildMainPage(framePort) {
  // Built AFTER the frame port is known — never a module constant.
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>live scroll — main site</title>
<style>
  html,body { margin:0; padding:0; }
  body { height:3000px; background:#f7f7f7; font:14px system-ui; }
  #scroller { position:fixed; top:20px; left:20px; width:320px; height:200px;
              overflow:auto; background:#eef; border:1px solid #99a; }
  #scroller .content { height:1200px; background:linear-gradient(#f66,#66f); }
  #xframe { position:fixed; top:260px; left:20px; width:420px; height:260px;
            border:1px solid #6a9; }
</style></head>
<body>
  <div id="scroller"><div class="content"></div></div>
  <iframe id="xframe" src="http://localhost:${framePort}/frame.html"></iframe>
  <h1>main site body (window scrolls)</h1>
</body></html>`;
}

async function startServers() {
  const frameState = { lastY: 0, reports: 0 };

  // Frame server first: its port must be known before the main page string
  // is built. Bound on '::' so localhost reaches it over v6 and v4.
  const frame = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/report') {
      frameState.lastY = Number(url.searchParams.get('y')) || 0;
      frameState.reports++;
      res.writeHead(204).end();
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

async function evalJs(expr) {
  const r = await ctx.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
  if (r && r.exceptionDetails) throw new Error(`evaluate failed: ${expr}`);
  return r && r.result ? r.result.value : undefined;
}

async function readScrolls() {
  const winY = Number(await evalJs('window.scrollY')) || 0;
  const divY = Number(await evalJs('document.getElementById("scroller").scrollTop')) || 0;
  const frameY = ctx.servers.frameState.lastY;
  return { winY, divY, frameY };
}

// A cross-origin frame cannot be scrolled/reset from the parent — reloading
// it is the reset that works across the site boundary (setting iframe.src is
// a parent-side DOM attribute write, allowed cross-origin).
async function resetFrameScroll() {
  const { frameState, framePort } = ctx.servers;
  const baseline = frameState.reports;
  frameState.lastY = 0;
  await evalJs(
    `document.getElementById("xframe").src = "http://localhost:${framePort}/frame.html?r=${++frameReloadSeq}"`
  );
  await waitFor(() => frameState.reports > baseline, 10000, 'fresh frame scroll report');
  frameState.lastY = 0; // the load report itself is y=0; normalize
}

async function resetScrolls() {
  await evalJs('window.scrollTo(0,0)');
  await evalJs('document.getElementById("scroller").scrollTop = 0');
  if (ctx.servers.frameState.lastY !== 0) await resetFrameScroll();
  ctx.servers.frameState.lastY = 0;
  await new Promise((r) => setTimeout(r, 250));
}

// Points the operator's finger would land on, in main-page CSS px. The
// window target is computed live (near bottom-right, clear of the fixed
// div and iframe) instead of hard-coded — it must hit body/html.
const DELTA_Y = 300;

async function targets() {
  const [w, h] = await evalJs('[window.innerWidth, window.innerHeight]');
  return {
    window: { x: Math.max(60, w - 80), y: Math.max(60, h - 80) },
    div: { x: 60, y: 60 },     // inside #scroller (20,20,320x200)
    iframe: { x: 60, y: 300 }, // inside #xframe (20,260,420x260)
  };
}

/** Runs ONE scroll command through the REAL bridge mapping and returns
 *  what the page did. */
async function injectScroll(target, settleMs = 500) {
  const cmd = { type: 'scroll', x: target.x, y: target.y, deltaX: 0, deltaY: DELTA_Y };
  const t0 = Date.now();
  const res = await injectOneCommand(cmd, makeIo(ctx.cdp), 100);
  const ackMs = Date.now() - t0;
  // Smooth scrolling animates — give the page time to settle before reading.
  await new Promise((r) => setTimeout(r, settleMs));
  const scrolls = await readScrolls();
  return { ...res, ackMs, ...scrolls };
}

before(async () => {
  // Reap leftovers of earlier crashed runs before touching the port.
  const reaped = await reapStaleTestChromes();
  if (reaped.killed.length || reaped.removedProfiles.length) {
    console.error(
      `[scroll-e2e] reaped ${reaped.killed.length} stale chrome pid(s), ` +
        `${reaped.removedProfiles.length} stale profile(s)`
    );
  }
  await ensurePortFree(CDP_PORT);
  ctx.servers = await startServers();
  ctx.chrome = await startChrome({ port: CDP_PORT, profilePrefix: 'wp-scroll-chrome-' });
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

  // The frame announces itself by beaconing y=0 — cross-site means the
  // parent cannot ask, the frame must say so itself.
  await waitFor(() => ctx.servers.frameState.reports > 0, 20000, 'first frame scroll report');

  // Assert the iframe is CROSS-SITE, two independent signals:
  // (1) the parent cannot read contentWindow.document (SecurityError), and
  // (2) Chrome process-isolates it — a separate target for the localhost
  //     document appears in the target list (type 'iframe' for OOPIFs).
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
  assert.ok(
    frameTarget,
    'the localhost frame must appear as its own (process-isolated) target'
  );

  await resetScrolls();
});

after(async () => {
  if (ctx.cdp) ctx.cdp.close();
  await cleanupChrome(ctx.chrome, CDP_PORT); // kill + profile rm, idempotent
  if (ctx.servers) {
    await new Promise((r) => ctx.servers.main.close(r));
    await new Promise((r) => ctx.servers.frame.close(r));
  }
});

test('wp-scroll: one scroll command reaches the window, a same-origin div and a CROSS-SITE iframe', async () => {
  const TARGETS = await targets();
  await resetScrolls();

  const win = await injectScroll(TARGETS.window);
  assert.ok(win.winY > 0, `the window must scroll (winY=${win.winY})`);
  assert.equal(win.divY, 0, 'the div must NOT scroll for a point outside it');
  assert.equal(win.frameY, 0, 'the iframe must NOT scroll for a point outside it');

  await resetScrolls();
  const div = await injectScroll(TARGETS.div);
  assert.ok(div.divY > 0, `the same-origin overflow div must scroll (divY=${div.divY})`);
  assert.equal(div.winY, 0, 'the window must NOT scroll for a point inside the div');
  assert.equal(div.frameY, 0, 'the iframe must NOT scroll for a point outside it');

  await resetScrolls();
  const frame = await injectScroll(TARGETS.iframe);
  assert.ok(
    frame.frameY > 0,
    `the CROSS-SITE iframe content must scroll (frameY=${frame.frameY}) — ` +
      'the runtime-evaluate fallback cannot reach it, only a real wheel event can'
  );
  assert.equal(frame.winY, 0, 'the window must NOT scroll for a point inside the iframe');
  assert.equal(frame.divY, 0, 'the div must NOT scroll for a point inside the iframe');
});

test('wp-scroll: the scroll command is a real wheel event at the operator point', () => {
  const { messages, awaits } = injectCommandMessages(
    { type: 'scroll', x: 40, y: 50, deltaX: 0, deltaY: 300 },
    100
  );
  const wheel = messages.find((m) => m.method === 'Input.dispatchMouseEvent');
  assert.ok(wheel, 'the scroll must dispatch a mouse event');
  assert.equal(wheel.params.type, 'mouseWheel');
  assert.equal(wheel.params.x, 40);
  assert.equal(wheel.params.y, 50);
  assert.equal(wheel.params.deltaY, 300);
  assert.ok(
    awaits.some((a) => a.id === wheel.id),
    'the wheel must be awaited (a bounded wait, so a hang cannot freeze the queue)'
  );
});
