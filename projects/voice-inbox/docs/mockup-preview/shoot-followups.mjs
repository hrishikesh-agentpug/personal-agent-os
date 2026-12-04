// Follow-ups v2: screenshots of the REAL shell against app-preview-server.mjs
// (dummy data). Usage:
//   PREVIEW_INFO=/tmp/preview.json node docs/mockup-preview/app-preview-server.mjs &
//   node docs/mockup-preview/shoot-followups.mjs /tmp/preview.json [chromium path]
// Writes v231-*.png beside this file. Needs playwright-core + a Chromium.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(new URL('../../package.json', import.meta.url));
const { chromium } = require('playwright-core');
const info = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const exe = process.argv[3] ?? '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const base = `http://127.0.0.1:${info.port}`;
const errors = [];

const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });

async function page(opts = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport ?? { width: 390, height: 844 },
    deviceScaleFactor: 2,
    serviceWorkers: 'block',
    colorScheme: opts.dark ? 'dark' : 'light',
  });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await p.goto(base + '/');
  await p.evaluate(([t, ten]) => {
    localStorage.setItem('vi.session_token', t);
    localStorage.setItem('vi.tenant_id', ten);
    localStorage.setItem('vi.notify_banner_dismissed', '1');
  }, [info.token, info.tenant]);
  return p;
}
async function open(p, conv) {
  await p.goto(`${base}/?r=${Math.random()}#c=${conv}`);
  await p.waitForTimeout(1200);
}
async function scrollTo(p, text) {
  await p.locator(`text=${text}`).first().scrollIntoViewIfNeeded();
  await p.waitForTimeout(200);
}
const shot = (p, name) => p.screenshot({ path: `${here}v231-${name}.png` });

// 1. The waiting states on a running conversation.
let p = await page();
await open(p, info.A);
await scrollTo(p, 'actually use Postgres');
await p.evaluate(() => window.scrollBy(0, 400));
await p.waitForTimeout(200);
await shot(p, '01-waiting-states');

// 2. Ask answered under its question, acknowledgement, and the work-log marker.
await open(p, info.A);
await p.locator('text=/Worked for/').first().click();
await p.waitForTimeout(300);
await scrollTo(p, 'You asked');
await shot(p, '02-ask-answer-and-marker');

// 13. Dark theme, 14. desktop split view.
const dark = await page({ dark: true });
await open(dark, info.A);
await scrollTo(dark, 'actually use Postgres');
await dark.evaluate(() => window.scrollBy(0, 400));
await dark.waitForTimeout(200);
await shot(dark, '13-dark');
const desk = await page({ viewport: { width: 1280, height: 860 } });
await open(desk, info.A);
await desk.waitForTimeout(500);
await shot(desk, '14-desktop');


// 3–5. The composer: split Send, its menu, a pick.
await open(p, info.A);
await p.locator('[aria-label="Type it"], [aria-label="Type instead"]').first().click();
await p.waitForTimeout(400);
await p.locator('.composer textarea').first().fill('also add an index on customer_id');
await shot(p, '03-composer-split-send');
await p.locator('.fu-caret').click();
await p.waitForTimeout(300);
await shot(p, '04-composer-menu');
await p.locator('.fu-menu .menu-row', { hasText: 'Redirect now' }).first().click();
await p.waitForTimeout(200);
await shot(p, '05-composer-picked-redirect');

// 6. The menu while the worker waits on a typed question: Answer.
await open(p, info.C);
await p.locator('[aria-label="Type it"], [aria-label="Type instead"]').first().click();
await p.waitForTimeout(400);
await p.locator('.composer textarea').first().fill('staging-eu');
await p.locator('.fu-caret').click();
await p.waitForTimeout(300);
await shot(p, '06-composer-menu-answer');

// 7–9. Tap a follow-up: its options; an automatic redirect's options; edit.
await open(p, info.A);
await p.locator('.turn-said', { hasText: 'README' }).first().click();
await p.waitForTimeout(300);
await shot(p, '07-options-queued');
await p.keyboard.press('Escape');
await open(p, info.A);
await p.locator('.turn-said', { hasText: 'Postgres' }).first().click();
await p.waitForTimeout(300);
await shot(p, '08-options-auto-redirect');
await p.locator('.menu-row', { hasText: 'Edit' }).first().click().catch(() => {});
await p.waitForTimeout(300);
await shot(p, '09-edit');

// 10. After a redirect across CLIs: the status and the work-log marker.
await open(p, info.B);
await p.locator('text=/Worked for/').first().click();
await p.waitForTimeout(300);
await shot(p, '10-redirected-cross-cli');

// 11. The remaining statuses.
await open(p, info.D);
await scrollTo(p, 'how many are left');
await p.evaluate(() => window.scrollBy(0, 300));
await p.waitForTimeout(200);
await shot(p, '11-other-statuses');

// 12. The list: a busy conversation reads "Working on it".
await p.goto(`${base}/?r=list`);
await p.waitForTimeout(1200);
await shot(p, '12-list');

console.log(JSON.stringify({ errors }));
await browser.close();
