// One SQLite library per process (single-sqlite wave, 2026-11-23): pa seam pins.
// SD1 dist scan (by construction), SD2-SD5 child-process behavior, SD6 version twin.
// SD7/SD8 (pa/bin/pa.ts wiring) belong to WP-A2 and are appended there.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const PA_DIST = join(__dirname, '..');
const PA_ROOT = join(PA_DIST, '..');
const REPO_ROOT = join(PA_ROOT, '..');
const SEAM_JS = join(PA_DIST, 'src', 'lib', 'sqlite-driver.js');

const DIRECT_LOAD =
  /\b(?:require|import)\s*\(\s*['"]better-sqlite3['"]\s*\)|\bfrom\s*['"]better-sqlite3['"]|(?:[A-Za-z_$][\w$]*|\))\s*\(\s*['"]better-sqlite3['"]\s*\)/;

function walkJs(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkJs(p, out);
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

/** Files under `base`/{src,bin,mcp} whose JS text loads better-sqlite3 directly. */
function scanOffenders(base: string): string[] {
  const hits: string[] = [];
  for (const sub of ['src', 'bin', 'mcp']) {
    for (const f of walkJs(join(base, sub))) {
      if (DIRECT_LOAD.test(readFileSync(f, 'utf8'))) hits.push(relative(base, f).split(sep).join('/'));
    }
  }
  return hits.sort();
}

function runChild(body: string, tmp: string): { code: number | null; out: string; err: string } {
  const script = join(tmp, 'child.cjs');
  writeFileSync(script, `const seam = require(${JSON.stringify(SEAM_JS)});\n${body}\n`);
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

describe('sqlite-driver (pa seam)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'sqlite-driver-'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('SD1: no pa module loads better-sqlite3 except the seam', () => {
    const offenders = scanOffenders(PA_DIST);
    assert.deepEqual(
      offenders,
      ['src/lib/sqlite-driver.js'],
      'open sqlite through pa/src/lib/sqlite-driver.ts openSqliteDb — a direct better-sqlite3 load puts a second SQLite library in the voice-inbox process',
    );
  });

  it('SD1 can-fail: the scanner flags a planted direct load (and every spelling)', () => {
    const planted = join(tmp, 'src');
    mkdirSync(planted, { recursive: true });
    writeFileSync(join(planted, 'bad.js'), 'const D = require("better-sqlite3");\n');
    writeFileSync(join(planted, 'bad2.js'), "const D = createRequire(import.meta.url)('better-sqlite3');\n");
    writeFileSync(join(planted, 'bad3.js'), "import D from 'better-sqlite3';\n");
    writeFileSync(join(planted, 'ok.js'), '// mentions better-sqlite3 only in a comment\nconst x = 1;\n');
    assert.deepEqual(scanOffenders(tmp), ['src/bad.js', 'src/bad2.js', 'src/bad3.js']);
  });

  it('SD2: unbound openSqliteDb works and leaves the slot unset', () => {
    const r = runChild(
      [
        "const db = seam.openSqliteDb(':memory:');",
        "db.exec('CREATE TABLE t(x)'); db.prepare('INSERT INTO t VALUES (1)').run();",
        "const n = db.prepare('SELECT count(*) c FROM t').get().c; db.close();",
        "console.log(JSON.stringify({ n, slot: globalThis[Symbol.for('pa.sqlite.driver.v1')] === undefined, read: seam.readSqliteDriverSlot() === undefined }));",
      ].join('\n'),
      tmp,
    );
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { n: 1, slot: true, read: true });
  });

  it('SD3: bindSqliteDriver binds owner pa once and returns the same object', () => {
    const r = runChild(
      [
        'const a = seam.bindSqliteDriver(); const b = seam.bindSqliteDriver();',
        "const d = Object.getOwnPropertyDescriptor(globalThis, Symbol.for('pa.sqlite.driver.v1'));",
        "console.log(JSON.stringify({ owner: a.owner, dirOk: a.packageDir === seam.ownSqlitePackageDir(), same: a === b,",
        "  fn: typeof a.Database === 'function', frozen: Object.isFrozen(a), w: d.writable, c: d.configurable, e: d.enumerable,",
        '  key: seam.SQLITE_DRIVER_SLOT_KEY }));',
      ].join('\n'),
      tmp,
    );
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), {
      owner: 'pa',
      dirOk: true,
      same: true,
      fn: true,
      frozen: true,
      w: false,
      c: false,
      e: false,
      key: 'pa.sqlite.driver.v1',
    });
  });

  it('SD4: a pre-bound slot wins; pa never loads its own copy', () => {
    const r = runChild(
      [
        'class FakeDb { constructor(p, o) { this.p = p; this.o = o; } }',
        "const fake = { Database: FakeDb, packageDir: '/fake', owner: 'voice-inbox' };",
        "Object.defineProperty(globalThis, Symbol.for('pa.sqlite.driver.v1'), { value: fake });",
        "const db = seam.openSqliteDb('f.db', { readonly: true });",
        'const bound = seam.bindSqliteDriver();',
        'const loaded = Object.keys(require.cache).filter((k) => /better-sqlite3[\\\\/]lib[\\\\/]database\\.js$/.test(k));',
        'console.log(JSON.stringify({ isFake: db instanceof FakeDb, p: db.p, ro: db.o.readonly, same: bound === fake, loaded }));',
      ].join('\n'),
      tmp,
    );
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { isFake: true, p: 'f.db', ro: true, same: true, loaded: [] });
  });

  it('SD5: a malformed slot throws', () => {
    const r = runChild(
      [
        "Object.defineProperty(globalThis, Symbol.for('pa.sqlite.driver.v1'), { value: {} });",
        "try { seam.openSqliteDb(':memory:'); console.log('no-throw'); } catch (e) { console.log(e.message); }",
      ].join('\n'),
      tmp,
    );
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, 'sqlite driver slot is malformed');
  });

  it('SD6: pa and voice-inbox declare the same better-sqlite3 range and lock the same version', () => {
    const pa = JSON.parse(readFileSync(join(PA_ROOT, 'package.json'), 'utf8'));
    const vi = JSON.parse(readFileSync(join(REPO_ROOT, 'projects', 'voice-inbox', 'package.json'), 'utf8'));
    assert.ok(pa.dependencies['better-sqlite3']);
    assert.equal(pa.dependencies['better-sqlite3'], vi.dependencies['better-sqlite3']);
    const lockVer = (p: string): string =>
      JSON.parse(readFileSync(p, 'utf8')).packages['node_modules/better-sqlite3'].version as string;
    const pv = lockVer(join(PA_ROOT, 'package-lock.json'));
    const vv = lockVer(join(REPO_ROOT, 'projects', 'voice-inbox', 'package-lock.json'));
    assert.ok(pv);
    assert.equal(pv, vv);
  });

  it('SD7: pa/bin/pa.ts binds the driver first in main(), fail-open', () => {
    const src = readFileSync(join(PA_ROOT, 'bin', 'pa.ts'), 'utf8').replace(/\r\n/g, '\n');
    const head = 'async function main(): Promise<void> {\n';
    const at = src.indexOf(head);
    assert.ok(at >= 0, 'main() found');
    const after = src.slice(at + head.length);
    const lines = after.split('\n').filter((l) => l.trim() !== '').slice(0, 2);
    assert.deepEqual(lines, ['  try {', '    bindSqliteDriver();']);
    const argsAt = after.indexOf('const args = process.argv.slice(2);');
    assert.ok(argsAt > 0, 'args line follows the bind');
    assert.ok(after.slice(0, argsAt).includes('catch (err)'), 'bind is fail-open');
  });

  it('SD8: the real built CLI binds the process driver (owner pa)', () => {
    const cli = join(PA_DIST, 'bin', 'pa.js');
    assert.equal(existsSync(cli), true, `built CLI present at ${cli}`);
    const paHome = join(tmp, 'pa-home');
    mkdirSync(paHome, { recursive: true });
    const preload = join(tmp, 'preload.cjs');
    writeFileSync(
      preload,
      "process.on('exit', () => process.stderr.write('SQ_SLOT_OWNER=' + (globalThis[Symbol.for('pa.sqlite.driver.v1')]?.owner ?? 'none') + '\\n'));\n",
    );
    const r = spawnSync(process.execPath, ['-r', preload, cli, 'help'], {
      env: { ...process.env, PA_HOME: paHome, PA_WORKER_TENANT_ROLE: '' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /SQ_SLOT_OWNER=pa\b/);
  });
});
