/**
 * One SQLite library per process — voice-inbox seam pins (single-sqlite wave,
 * 2026-11-23, SPEC section 5 WP-B). VD1 twin pin, VD2 dist pin, VD3-VD5 child
 * process behavior, VD6 server.ts wiring pin.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VI_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const VI_DIST = join(VI_ROOT, 'dist');
const DRIVER_JS_URL = pathToFileURL(join(VI_DIST, 'sqlite-driver.js')).href;

const SEAM_HINT =
  'open sqlite through projects/voice-inbox/src/sqlite-driver.ts openSqliteDb — a direct better-sqlite3 load puts a second SQLite library in the voice-inbox process';

const LOAD_RES = [
  /\b(?:require|import)\s*\(\s*['"]better-sqlite3['"]\s*\)|\bfrom\s*['"]better-sqlite3['"]/,
  /(?:[A-Za-z_$][\w$]*|\))\s*\(\s*['"]better-sqlite3['"]\s*\)/,
];

/** Flat scan of `dir/*.js` for a value load of better-sqlite3; returns offender basenames. */
function scanFlatDir(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue;
    const text = readFileSync(join(dir, name), 'utf8');
    if (LOAD_RES.some((re) => re.test(text))) out.push(name);
  }
  return out.sort();
}

function runChild(script: string): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'vi-sqlite-driver-'));
  try {
    const file = join(dir, 'child.mjs');
    writeFileSync(file, script);
    const out = execFileSync(process.execPath, [file], { encoding: 'utf8', windowsHide: true });
    return JSON.parse(out.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('sqlite seam (voice-inbox)', () => {
  it('VD1: slot key and owner vocabulary twin the pa seam', () => {
    const paSrc = readFileSync(join(REPO_ROOT, 'pa', 'src', 'lib', 'sqlite-driver.ts'), 'utf8');
    const viSrc = readFileSync(join(VI_ROOT, 'src', 'sqlite-driver.ts'), 'utf8');
    const keyRe = /export const SQLITE_DRIVER_SLOT_KEY = '([^']+)'/;
    assert.equal(keyRe.exec(paSrc)?.[1], 'pa.sqlite.driver.v1');
    assert.equal(keyRe.exec(viSrc)?.[1], 'pa.sqlite.driver.v1');
    const ownerRe = /export type SqliteDriverOwner = 'pa' \| 'voice-inbox';/;
    assert.match(paSrc, ownerRe);
    assert.match(viSrc, ownerRe);
  });

  it('VD2: only the seam value-loads better-sqlite3 in dist (planted case flagged)', () => {
    const offenders = scanFlatDir(VI_DIST);
    assert.deepEqual(offenders, ['sqlite-driver.js'], SEAM_HINT);
    const tmp = mkdtempSync(join(tmpdir(), 'vi-sqlite-scan-'));
    try {
      writeFileSync(join(tmp, 'planted.js'), 'const D = require("better-sqlite3");\n');
      writeFileSync(join(tmp, 'planted2.js'), "const D = createRequire(import.meta.url)('better-sqlite3');\n");
      writeFileSync(join(tmp, 'comment.js'), '// mentions better-sqlite3 only in a comment\n');
      assert.deepEqual(scanFlatDir(tmp), ['planted.js', 'planted2.js']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('VD3: unbound openSqliteDb works and leaves the slot undefined', () => {
    const r = runChild(`
      import { openSqliteDb, readSqliteDriverSlot } from ${JSON.stringify(DRIVER_JS_URL)};
      const db = openSqliteDb(':memory:');
      const ok = db.prepare('select 1 as x').get().x === 1;
      db.close();
      console.log(JSON.stringify({ ok, slot: readSqliteDriverSlot() === undefined }));
    `);
    assert.equal(r.ok, true);
    assert.equal(r.slot, true);
  });

  it('VD3b: bindSqliteDriver binds voice-inbox owner and is idempotent', () => {
    const r = runChild(`
      import { bindSqliteDriver, ownSqlitePackageDir } from ${JSON.stringify(DRIVER_JS_URL)};
      const a = bindSqliteDriver();
      const b = bindSqliteDriver();
      console.log(JSON.stringify({ owner: a.owner, dirOk: a.packageDir === ownSqlitePackageDir(), same: a === b }));
    `);
    assert.equal(r.owner, 'voice-inbox');
    assert.equal(r.dirOk, true);
    assert.equal(r.same, true);
  });

  it('VD4: a pre-bound slot wins and this package copy is never loaded', () => {
    const r = runChild(`
      import { createRequire } from 'node:module';
      class FakeDb { constructor(p, o) { this.p = p; this.o = o; } }
      const fake = { Database: FakeDb, packageDir: '/fake', owner: 'pa' };
      Object.defineProperty(globalThis, Symbol.for('pa.sqlite.driver.v1'), { value: fake });
      const { openSqliteDb, bindSqliteDriver } = await import(${JSON.stringify(DRIVER_JS_URL)});
      const d = openSqliteDb('f.db', { readonly: true });
      const cache = Object.keys(createRequire(import.meta.url).cache);
      console.log(JSON.stringify({
        isFake: d instanceof FakeDb && d.p === 'f.db' && d.o.readonly === true,
        bound: bindSqliteDriver() === fake,
        loaded: cache.some((k) => /better-sqlite3[\\\\/]lib[\\\\/]database\\.js$/.test(k)),
      }));
    `);
    assert.equal(r.isFake, true);
    assert.equal(r.bound, true);
    assert.equal(r.loaded, false);
  });

  it('VD5: a malformed slot throws', () => {
    const r = runChild(`
      Object.defineProperty(globalThis, Symbol.for('pa.sqlite.driver.v1'), { value: {} });
      const { openSqliteDb } = await import(${JSON.stringify(DRIVER_JS_URL)});
      let msg = '';
      try { openSqliteDb(':memory:'); } catch (e) { msg = e.message; }
      console.log(JSON.stringify({ msg }));
    `);
    assert.equal(r.msg, 'sqlite driver slot is malformed');
  });

  it('VD6: server.ts wires bind (fail-open) before openLedger and the guard at both stages', () => {
    const src = readFileSync(join(VI_ROOT, 'src', 'server.ts'), 'utf8');
    const bindAt = src.indexOf('bindSqliteDriver();');
    const openAt = src.indexOf('const db = openLedger(ledgerPath());');
    assert.ok(bindAt > 0 && openAt > bindAt, 'bind must precede openLedger');
    const tryAt = src.lastIndexOf('try {', bindAt);
    const catchAt = src.indexOf('catch (err)', bindAt);
    assert.ok(tryAt > 0 && bindAt - tryAt < 40 && catchAt > bindAt && catchAt < openAt, 'bind must sit in a try/catch (err)');
    const checkAt = src.indexOf('if (check) {');
    const checkEnd = src.indexOf('\n  }\n', checkAt);
    const bootAt = src.indexOf("runSqliteGuard('boot'");
    const engineStartAt = src.indexOf('startChannelEngine({');
    assert.ok(checkAt > 0 && bootAt > checkEnd && bootAt < engineStartAt, 'boot guard after the --check block, before the engine');
    const afterEngine = src.indexOf('await startChannelEngine(');
    const loadedAt = src.indexOf("runSqliteGuard('engine-loaded'");
    assert.ok(afterEngine > 0 && loadedAt > afterEngine, 'engine-loaded guard after startChannelEngine');
  });
});
