import './test-env-guard.js';
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolvePythonCommand } from '../src/lib/python.js';

// E2E for the single-SQLite-per-process wave (plans/2026-11-23-single-sqlite-per-process-SPEC.md, WP-C).
// Each arm runs in its OWN child process: the driver slot is process-global and non-configurable.
// On Windows every arm skips: mandatory per-handle locks make the two-library WAL split unformable,
// so a green here proves compile + skip only, never the fix. The POSIX run is WP-E / CI.

const WIN32_SKIP =
  'POSIX-only: Windows locks are mandatory per handle and an open file cannot be unlinked, so the two-library WAL split cannot form; CI runs this on ubuntu and macos';
const SKIP = process.platform === 'win32' ? WIN32_SKIP : false;

const PY_INSERT =
  "import sqlite3,sys\nc=sqlite3.connect(sys.argv[1],timeout=5)\nc.execute(\"INSERT INTO e2e_probe(who) VALUES('PY1')\")\nc.commit()\nc.close()\n";
const PY_READ =
  "import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1],timeout=5)\nprint(json.dumps([r[0] for r in c.execute('SELECT who FROM e2e_probe ORDER BY id')]))\nc.close()\n";

function findRepoRoot(startDir: string): string {
  let dir = startDir;
  while (!existsSync(join(dir, 'projects', 'voice-inbox', 'src', 'ledger.ts'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('repo root not found above ' + startDir);
    dir = up;
  }
  return dir;
}

// The scenario every mode runs (spec WP-C item 5). Plain CommonJS, written to a temp dir.
const SCENARIO = String.raw`'use strict';
const { statSync, existsSync, mkdirSync, copyFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join, dirname } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

const mode = process.env.SQ_MODE;
const db = process.env.SQ_DB;
const paDist = process.env.SQ_PA_DIST;
const viDist = process.env.SQ_VI_DIST;
const py = process.env.SQ_PY;
const copyDir = process.env.SQ_COPY_DIR;
const PY_INSERT = process.env.SQ_PY_INSERT;
const PY_READ = process.env.SQ_PY_READ;

function images() {
  const so = process.report.getReport().sharedObjects || [];
  return new Set(so.filter((p) => /better_sqlite3\.node$/.test(p))).size;
}
function runPy(code) {
  const r = spawnSync(py, ['-c', code, db], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('python failed: ' + (r.stderr || r.error));
  return r.stdout;
}
function ino(p) { return existsSync(p) ? statSync(p).ino : null; }
const PROBE = 'CREATE TABLE IF NOT EXISTS e2e_probe(id INTEGER PRIMARY KEY, who TEXT NOT NULL)';

(async () => {
  if (mode === 'pa-host-setup') {
    const vi = await import(pathToFileURL(join(viDist, 'ledger.js')).href);
    const h = vi.openLedger(db);
    h.exec(PROBE);
    h.close();
    console.log(JSON.stringify({ mode, setup: true }));
    return;
  }
  const paRequire = createRequire(join(paDist, 'x.js'));
  let A;
  let openB;
  if (mode === 'witness' || mode === 'control') {
    const D = paRequire('better-sqlite3');
    A = new D(db);
    A.pragma('journal_mode = WAL');
    if (mode === 'witness') {
      const src = join(dirname(paRequire.resolve('better-sqlite3/package.json')), 'build', 'Release', 'better_sqlite3.node');
      const dst = join(copyDir, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      openB = () => new D(db, { nativeBinding: dst });
    } else {
      openB = () => new D(db);
    }
    A.exec(PROBE);
  } else if (mode === 'vi-host') {
    const slotFile = join(viDist, 'sqlite-driver.js');
    if (existsSync(slotFile)) (await import(pathToFileURL(slotFile).href)).bindSqliteDriver();
    const vi = await import(pathToFileURL(join(viDist, 'ledger.js')).href);
    A = vi.openLedger(db);
    A.exec(PROBE);
    openB = () => paRequire(join(paDist, 'src', 'lib', 'voice-inbox-transcribe.js')).openLedgerForWrite(db);
  } else if (mode === 'pa-host') {
    const slotFile = join(paDist, 'src', 'lib', 'sqlite-driver.js');
    if (existsSync(slotFile)) paRequire(slotFile).bindSqliteDriver();
    A = paRequire(join(paDist, 'src', 'lib', 'voice-inbox-transcribe.js')).openLedgerForWrite(db);
    openB = async () => (await import(pathToFileURL(join(viDist, 'ledger.js')).href)).openLedger(db);
  } else {
    throw new Error('unknown mode ' + mode);
  }

  A.prepare('INSERT INTO e2e_probe(who) VALUES (?)').run('A1');
  const walIno0 = ino(db + '-wal');
  const B = await openB();
  B.prepare('INSERT INTO e2e_probe(who) VALUES (?)').run('B1');
  const imagesDuringB = images();
  B.close();
  const walAfterB = ino(db + '-wal');
  A.prepare('INSERT INTO e2e_probe(who) VALUES (?)').run('A2');
  runPy(PY_INSERT);
  const aSeesPy = A.prepare("SELECT count(*) AS n FROM e2e_probe WHERE who='PY1'").get().n === 1;
  const imagesNow = images();
  const slot = globalThis[Symbol.for('pa.sqlite.driver.v1')];
  const slotOwner = slot && slot.owner !== undefined ? slot.owner : null;
  A.close();
  const final = JSON.parse(runPy(PY_READ));
  console.log(JSON.stringify({ mode, walIno0, walAfterB, imagesDuringB, aSeesPy, images: imagesNow, slotOwner, final }));
})().catch((e) => { console.error((e && e.stack) || String(e)); process.exit(1); });
`;

// Preload for the self-improver entry arm: the REAL entry runs as the process main module, and its
// first step (loadConfig) is replaced by the two-package open sequence of the nightly run, which
// then exits - nothing of the nightly loop itself runs.
const ENTRY_PROBE = String.raw`'use strict';
const Module = require('node:module');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

const paDist = process.env.SQ_PA_DIST;
const db = process.env.SQ_DB;

function runPy(code) {
  const r = spawnSync(process.env.SQ_PY, ['-c', code, db], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('python failed: ' + (r.stderr || r.error));
  return r.stdout;
}

async function scenario() {
  const A = require(join(paDist, 'src', 'lib', 'sqlite-driver.js')).openSqliteDb(db);
  A.pragma('journal_mode = WAL');
  A.exec('CREATE TABLE e2e_probe(id INTEGER PRIMARY KEY, who TEXT NOT NULL)');
  A.prepare('INSERT INTO e2e_probe(who) VALUES (?)').run('A1');
  const vi = await import(pathToFileURL(join(process.env.SQ_VI_DIST, 'ledger.js')).href);
  const B = vi.openLedger(db);
  B.prepare('INSERT INTO e2e_probe(who) VALUES (?)').run('B1');
  B.close();
  A.prepare('INSERT INTO e2e_probe(who) VALUES (?)').run('A2');
  runPy(process.env.SQ_PY_INSERT);
  const so = process.report.getReport().sharedObjects || [];
  const images = new Set(so.filter((p) => /better_sqlite3\.node$/.test(p))).size;
  const slot = globalThis[Symbol.for('pa.sqlite.driver.v1')];
  const aSeesPy = A.prepare("SELECT count(*) AS n FROM e2e_probe WHERE who='PY1'").get().n === 1;
  const final = JSON.parse(runPy(process.env.SQ_PY_READ));
  A.close();
  console.log(JSON.stringify({ images, aSeesPy, slotOwner: slot ? slot.owner : null, final }));
}

const configJs = join(paDist, 'src', 'config.js');
const load = Module._load;
let patched = false;
Module._load = function (request, parent, isMain) {
  const out = load.call(this, request, parent, isMain);
  if (!patched && parent && Module._resolveFilename(request, parent) === configJs) {
    patched = true;
    out.loadConfig = () => scenario().then(
      () => process.exit(0),
      (e) => { console.error((e && e.stack) || String(e)); process.exit(1); },
    );
  }
  return out;
};
`;

interface Result {
  mode: string;
  walIno0: number | null;
  walAfterB: number | null;
  imagesDuringB: number;
  aSeesPy: boolean;
  images: number;
  slotOwner: string | null;
  final: string[];
}

interface Env {
  root: string;
  paDist: string;
  viDist: string;
  py: string;
}

function setupEnv(): Env {
  const root = findRepoRoot(__dirname);
  const paDist = join(root, 'pa', 'dist');
  const viDist = join(root, 'projects', 'voice-inbox', 'dist');
  assert.ok(existsSync(join(viDist, 'ledger.js')), 'voice-inbox is not built — build it before the pa suite');
  const py = resolvePythonCommand();
  const probe = spawnSync(py, ['-c', 'import sqlite3'], { encoding: 'utf8' });
  assert.equal(probe.status, 0, `python with sqlite3 is required (${py}): ${probe.stderr || probe.error}`);
  return { root, paDist, viDist, py };
}

function runChild(env: Env, mode: string, dir: string, dbPath: string): Result {
  const script = join(dir, 'scenario.cjs');
  writeFileSync(script, SCENARIO);
  const r = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SQ_MODE: mode,
      SQ_DB: dbPath,
      SQ_PA_DIST: env.paDist,
      SQ_VI_DIST: env.viDist,
      SQ_PY: env.py,
      SQ_COPY_DIR: join(dir, 'copy'),
      SQ_PY_INSERT: PY_INSERT,
      SQ_PY_READ: PY_READ,
    },
  });
  assert.equal(r.status, 0, `${mode} child failed: ${r.stderr}\n${r.stdout}`);
  const line = r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  assert.ok(line, `${mode} child printed no JSON: ${r.stdout}`);
  return JSON.parse(line) as Result;
}

function diagnostics(t: TestContext, res: Result): void {
  t.diagnostic(`final(id order)=${JSON.stringify(res.final)}`);
  t.diagnostic(`walIno0=${res.walIno0} walAfterB=${res.walAfterB} aSeesPy=${res.aSeesPy}`);
  t.diagnostic(`imagesDuringB=${res.imagesDuringB} images=${res.images}`);
}

function withTemp(fn: (dir: string, dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'sq-e2e-'));
  mkdirSync(join(dir, 'copy'), { recursive: true });
  try {
    fn(dir, join(dir, 'e2e.sqlite'));
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

function assertControlShape(res: Result): void {
  assert.deepEqual(
    [...res.final].sort(),
    ['A1', 'A2', 'B1', 'PY1'],
    `rows lost in a one-library process: ${JSON.stringify(res.final)}`
  );
  assert.equal(res.aSeesPy, true, 'the long-lived handle did not see the python write');
  assert.equal(res.images, 1, `expected exactly one native better_sqlite3 image, saw ${res.images}`);
}

/** True when pa and voice-inbox resolve better-sqlite3 to the same real path (one install copy). */
function sameCopy(env: Env): boolean {
  const dirOf = (from: string): string =>
    realpathSync(dirname(createRequire(from).resolve('better-sqlite3/package.json')));
  return dirOf(join(env.paDist, 'x.js')) === dirOf(join(env.viDist, 'ledger.js'));
}

const ONE_COPY_SKIP =
  'this install has one better-sqlite3 copy (pa and voice-inbox resolve the same real path); the two-copy state cannot form here — CI fresh installs have two';

describe('one SQLite library per process (E2E)', () => {
  it('witness', { skip: SKIP }, (t) => {
    const env = setupEnv();
    withTemp((dir, dbPath) => {
      const res = runChild(env, 'witness', dir, dbPath);
      diagnostics(t, res);
      assert.equal(res.imagesDuringB, 2, 'could not load a second native image — the instrument cannot form the defect');
      assert.notDeepEqual(
        [...res.final].sort(),
        ['A1', 'A2', 'B1', 'PY1'],
        'two-library split did not reproduce on this host — the host arms prove nothing here'
      );
    });
  });

  it('control', { skip: SKIP }, (t) => {
    const env = setupEnv();
    withTemp((dir, dbPath) => {
      const res = runChild(env, 'control', dir, dbPath);
      diagnostics(t, res);
      assertControlShape(res);
    });
  });

  it('vi-host', { skip: SKIP }, (t) => {
    const env = setupEnv();
    if (sameCopy(env)) {
      t.skip(ONE_COPY_SKIP);
      return;
    }
    withTemp((dir, dbPath) => {
      const res = runChild(env, 'vi-host', dir, dbPath);
      diagnostics(t, res);
      assertControlShape(res);
      assert.equal(res.slotOwner, 'voice-inbox', 'the vi host did not bind the process driver');
    });
  });

  it('pa-host', { skip: SKIP }, (t) => {
    const env = setupEnv();
    if (sameCopy(env)) {
      t.skip(ONE_COPY_SKIP);
      return;
    }
    withTemp((dir, dbPath) => {
      runChild(env, 'pa-host-setup', dir, dbPath);
      const res = runChild(env, 'pa-host', dir, dbPath);
      diagnostics(t, res);
      assertControlShape(res);
      assert.equal(res.slotOwner, 'pa', 'the pa host did not bind the process driver');
    });
  });

  it('self-improver entry', { skip: SKIP }, (t) => {
    const env = setupEnv();
    if (sameCopy(env)) {
      t.skip(ONE_COPY_SKIP);
      return;
    }
    withTemp((dir, dbPath) => {
      const probe = join(dir, 'entry-probe.cjs');
      writeFileSync(probe, ENTRY_PROBE);
      const r = spawnSync(process.execPath, ['--require', probe, join(env.paDist, 'src', 'self-improver.js')], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          PA_HOME: dir,
          PA_NOTIFY_DISABLED: '1',
          SQ_DB: dbPath,
          SQ_PA_DIST: env.paDist,
          SQ_VI_DIST: env.viDist,
          SQ_PY: env.py,
          SQ_PY_INSERT: PY_INSERT,
          SQ_PY_READ: PY_READ,
        },
      });
      assert.equal(r.status, 0, `self-improver entry child failed: ${r.stderr}\n${r.stdout}`);
      const line = r.stdout.trim().split('\n').filter((l) => l.startsWith('{"images"')).pop();
      assert.ok(line, `the probe never ran inside the entry: ${r.stdout}\n${r.stderr}`);
      const res = JSON.parse(line) as Pick<Result, 'images' | 'aSeesPy' | 'slotOwner' | 'final'>;
      t.diagnostic(line);
      assert.equal(res.aSeesPy, true, 'the long-lived handle did not see the python write');
      assert.deepEqual([...res.final].sort(), ['A1', 'A2', 'B1', 'PY1'], `rows lost: ${JSON.stringify(res.final)}`);
      assert.equal(res.images, 1, `expected exactly one native better_sqlite3 image, saw ${res.images}`);
      assert.equal(res.slotOwner, 'pa', 'the self-improver entry did not bind the process driver');
    });
  });
});
