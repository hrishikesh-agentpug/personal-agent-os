/**
 * WP-1 (2026-10-24) — image viewer: opaque surface + pinch/pan/double-tap.
 *
 * Tests the REAL viewerZoomAt / viewerClamp functions sliced from
 * public/app.js (the app-steer-default.test.ts slice idiom: read the shell
 * asset as text, slice the REAL source, run it in a new Function), plus
 * source-level pins that verify the wiring in openImageOverlay, the .work-snap
 * tap sites, the CSS, and the sw.js cache bump.
 *
 * Can-fail witness: on the pre-build tree every subtest below fails —
 * viewerZoomAt/viewerClamp don't exist, openImageOverlay still builds
 * .scrim.attach-overlay, the .work-snap sites have no click handler, and
 * sw.js still carries v163.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
const STYLES_SRC = readFileSync(join(PKG_ROOT, 'public', 'styles.css'), 'utf8');
const SW_SRC = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');

/** Same sliceFn idiom as app-steer-default.test.ts. */
function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

describe('image viewer: viewerZoomAt (2026-10-24 WP-1)', () => {
  function loadViewerZoomAt() {
    const factory = new Function(
      sliceFn(APP_SRC, 'viewerZoomAt') + '\n; return { viewerZoomAt };'
    );
    return (factory() as {
      viewerZoomAt: (
        scale: number, tx: number, ty: number,
        stageW: number, stageH: number,
        nextScale: number, px: number, py: number
      ) => { scale: number, tx: number, ty: number };
    }).viewerZoomAt;
  }

  it('zooming at the stage centre leaves tx/ty at zero', () => {
    const f = loadViewerZoomAt();
    const r = f(1, 0, 0, 800, 600, 2, 400, 300);
    assert.equal(r.scale, 2);
    assert.equal(r.tx, 0);
    assert.equal(r.ty, 0);
  });

  it('zooming off-centre keeps the tapped point fixed under the cursor', () => {
    const f = loadViewerZoomAt();
    const stageW = 800, stageH = 600;
    const r = f(1, 0, 0, stageW, stageH, 2, 500, 300);
    // Before: image-coord under cursor x = (px - stageW/2 - tx) / scale = (500-400-0)/1 = 100
    // After:  image-coord under cursor x = (500-400-r.tx) / r.scale
    assert.equal(r.scale, 2);
    const imgBefore = (500 - stageW / 2 - 0) / 1;
    const imgAfter = (500 - stageW / 2 - r.tx) / r.scale;
    assert.equal(imgAfter, imgBefore, 'the image point under the cursor is preserved across zoom');
  });

  it('scale clamps at the upper bound (6)', () => {
    const f = loadViewerZoomAt();
    const r = f(6, 0, 0, 800, 600, 10, 400, 300);
    assert.equal(r.scale, 6);
  });

  it('scale clamps at the lower bound (1)', () => {
    const f = loadViewerZoomAt();
    const r = f(1, 0, 0, 800, 600, 0.3, 400, 300);
    assert.equal(r.scale, 1);
  });

  it('zooming out to 1 resets tx/ty to zero (recentre)', () => {
    const f = loadViewerZoomAt();
    const r = f(3, -50, -30, 800, 600, 1, 400, 300);
    assert.equal(r.scale, 1);
    assert.equal(r.tx, 0);
    assert.equal(r.ty, 0);
  });
});

describe('image viewer: viewerClamp (2026-10-24 WP-1)', () => {
  function loadViewerClamp() {
    const factory = new Function(
      sliceFn(APP_SRC, 'viewerClamp') + '\n; return { viewerClamp };'
    );
    return (factory() as {
      viewerClamp: (
        scale: number, tx: number, ty: number,
        stageW: number, stageH: number, baseW: number, baseH: number
      ) => { tx: number, ty: number };
    }).viewerClamp;
  }

  it('at 100% a smaller image is centred (tx=0, ty=0)', () => {
    const f = loadViewerClamp();
    const c = f(1, 50, 50, 800, 600, 400, 300);
    assert.equal(c.tx, 0);
    assert.equal(c.ty, 0);
  });

  it('at 100% an image larger than the stage is clamped to the half-overflow', () => {
    const f = loadViewerClamp();
    // baseW=1200, scale=1, w=1200, stageW=800 -> maxX = (1200-800)/2 = 200
    const c = f(1, 1000, 1000, 800, 600, 1200, 900);
    assert.equal(c.tx, 200);
    assert.equal(c.ty, 150); // (900-600)/2 = 150
  });

  it('at 200% a 500x400 image in an 800x600 frame clamps to +/-100', () => {
    const f = loadViewerClamp();
    // w = 500*2 = 1000, maxX = (1000-800)/2 = 100
    // h = 400*2 = 800, maxY = (800-600)/2 = 100
    const c = f(2, 5000, 5000, 800, 600, 500, 400);
    assert.equal(c.tx, 100);
    assert.equal(c.ty, 100);
  });
});

describe('image viewer: source pins (2026-10-24 WP-1)', () => {
  it('openImageOverlay builds a .imgviewer surface', () => {
    const src = sliceFn(APP_SRC, 'openImageOverlay');
    assert.match(src, /imgviewer/, 'openImageOverlay must build a .imgviewer element');
  });

  it('the image overlay has no opacity: 0.92 (opaque ground)', () => {
    assert.ok(!/opacity:\s*0\.92/.test(STYLES_SRC),
      'styles.css must not carry opacity: 0.92 (the old .attach-overlay rule)');
  });

  it('openImageOverlay no longer uses the scrim attach-overlay class', () => {
    const src = sliceFn(APP_SRC, 'openImageOverlay');
    assert.ok(!/attach-overlay/.test(src),
      'openImageOverlay must not reference the old .attach-overlay class');
  });

  it('snapOnDemand wires a click handler to openImageOverlay', () => {
    const src = sliceFn(APP_SRC, 'snapOnDemand');
    assert.match(src, /openImageOverlay/, 'snapOnDemand must open the viewer on tap');
  });

  it('the auto-snap site wires a click handler to openImageOverlay', () => {
    const anchor = 'attachSnap(img, task.task_id, ev.event_id)';
    const idx = APP_SRC.indexOf(anchor);
    assert.ok(idx !== -1, 'auto-snap attachSnap call not found');
    const window = APP_SRC.slice(idx, idx + 300);
    assert.match(window, /openImageOverlay/, 'auto-snap site must open the viewer on tap');
  });

  it('sw.js cache version is bumped past v163', () => {
    // The wave's contract is a bump PAST v163 — parity convention (capture-bar):
    // pin the threshold, never the frozen number, so later waves' bumps ride.
    const v = /const SHELL_CACHE = 'voice-inbox-shell-v(\d+)'/.exec(SW_SRC)?.[1];
    assert.ok(v, 'SHELL_CACHE declaration not found in sw.js');
    assert.ok(Number(v) >= 164, `sw.js SHELL_CACHE must be past v163 — saw v${v}`);
  });
});

describe('image viewer: Share and Save buttons (2026-11-01 vi-044dda65b5a7)', () => {
  it('openImageOverlay top chrome wires Share and Save icon buttons beside Close', () => {
    const src = sliceFn(APP_SRC, 'openImageOverlay');
    assert.match(src, /imgviewer-btn-share/, 'openImageOverlay must have share button with class imgviewer-btn-share');
    assert.match(src, /imgviewer-btn-save/, 'openImageOverlay must have save button with class imgviewer-btn-save');
    assert.match(src, /imgviewer-btn-close/, 'openImageOverlay must have close button with class imgviewer-btn-close');
    assert.match(src, /doShare/, 'openImageOverlay must define doShare handler');
    assert.match(src, /doSave/, 'openImageOverlay must define doSave handler');
    assert.match(src, /shareIcon\(18, 'currentColor'\)/, 'openImageOverlay share button must use shareIcon');
    assert.match(src, /downloadIcon\(18, 'currentColor'\)/, 'openImageOverlay save button must use downloadIcon');
  });

  it('doShare implementation uses navigator.share with File and falls back to anchor download', () => {
    const src = sliceFn(APP_SRC, 'openImageOverlay');
    assert.match(src, /navigator\.canShare/, 'doShare must check navigator.canShare');
    assert.match(src, /navigator\.share/, 'doShare must call navigator.share');
    assert.match(src, /new File\(/, 'doShare must create a File from the blob');
    assert.match(src, /attachmentExtension\(name\)/, 'doShare must use attachmentExtension for mime type');
    // Fallback anchor download
    assert.match(src, /fallbackDownload/, 'doShare must call fallbackDownload on failure');
    assert.match(src, /href: url/, 'fallbackDownload must use the blob URL');
    assert.match(src, /download:/, 'fallbackDownload must set download attribute');
  });

  it('downloadAttachment helper is defined and reused by openAttachment and openImageOverlay', () => {
    // downloadAttachment definition
    const dlSrc = sliceFn(APP_SRC, 'downloadAttachment');
    assert.match(dlSrc, /async function downloadAttachment/, 'downloadAttachment must be defined as async function');
    assert.match(dlSrc, /\/tasks\/.*\/attachments\/.*\/download/, 'downloadAttachment must POST to signed download endpoint');
    assert.match(dlSrc, /body\.token/, 'downloadAttachment must use body.token for download URL');
    assert.match(dlSrc, /return true/, 'downloadAttachment must return true on success');
    assert.match(dlSrc, /return false/, 'downloadAttachment must return false on failure');

    // openAttachment calls downloadAttachment for non-images
    const oaSrc = sliceFn(APP_SRC, 'openAttachment');
    assert.match(oaSrc, /downloadAttachment\(taskId, name\)/, 'openAttachment must call downloadAttachment for non-images');

    // openImageOverlay calls downloadAttachment via doSave
    const oiSrc = sliceFn(APP_SRC, 'openImageOverlay');
    assert.match(oiSrc, /downloadAttachment\(taskId, name\)/, 'openImageOverlay doSave must call downloadAttachment when taskId present');
  });

  it('sw.js SHELL_CACHE stays in step with app.js SHELL_VERSION', () => {
    // Extract version numbers from both files (version-agnostic)
    const appV = /const SHELL_VERSION = 'v(\d+)'/.exec(APP_SRC)?.[1];
    const swV = /const SHELL_CACHE = 'voice-inbox-shell-v(\d+)'/.exec(SW_SRC)?.[1];
    assert.ok(appV, 'SHELL_VERSION not found in app.js');
    assert.ok(swV, 'SHELL_CACHE not found in sw.js');
    assert.equal(swV, appV, `sw.js SHELL_CACHE (v${swV}) must match app.js SHELL_VERSION (v${appV})`);
  });
});
