/**
 * Boot guard tests (single-sqlite wave, 2026-11-23, SPEC section 4.3 + WP-B
 * G1-G5 + section 11 VD7). G2 measures a REAL require.cache with two loaded
 * native images; VD7 runs the real built server.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createRequire as nodeCreateRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openLedger } from '../ledger.js';
import {
  SQLITE_SPLIT_ALERT_BODY,
  SQLITE_SPLIT_ALERT_SUBJECT,
  SQLITE_SPLIT_DEDUP_KEY,
  inspectSqliteImages,
  runSqliteGuard,
  type SqliteGuardInspectDeps,
} from '../sqlite-guard.js';


const VI_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const VI_DIST = join(VI_ROOT, 'dist');
const GUARD_URL = pathToFileURL(join(VI_DIST, 'sqlite-guard.js')).href;

const VI = '/r/vi/node_modules/better-sqlite3';
const PA = '/r/pa/node_modules/better-sqlite3';

function deps(over: Partial<SqliteGuardInspectDeps> & { keys?: string[] }): SqliteGuardInspectDeps {
  return {
    repoRoot: '/r',
    platform: 'linux',
    viPackageDir: () => VI,
    cacheKeys: () => over.keys ?? [],
    realpath: (p) => p,
    existsSync: () => false,
    resolvePaCopy: () => null,
    ...over,
  };
}

const DB = (root: string) => `${root}/lib/database.js`;
const NODE = (root: string) => `${root}/build/Release/better_sqlite3.node`;

describe('sqlite guard classification (G1)', () => {
  it('win32 is skipped without a cache scan', () => {
    let scanned = false;
    const f = inspectSqliteImages('boot', deps({ platform: 'win32', cacheKeys: () => { scanned = true; return []; } }));
    assert.equal(f.reason, 'skipped-win32');
    assert.equal(f.split, false);
    assert.equal(scanned, false);
  });
  it('one copy is ok', () => {
    const f = inspectSqliteImages('boot', deps({ keys: [DB(VI), NODE(VI)] }));
    assert.equal(f.reason, 'ok');
    assert.deepEqual(f.loadedCopies, [VI]);
  });
  it('two database.js roots is second-copy-loaded', () => {
    const f = inspectSqliteImages('boot', deps({ keys: [DB(VI), DB(PA)] }));
    assert.equal(f.reason, 'second-copy-loaded');
    assert.equal(f.split, true);
  });
  it('two .node roots is second-copy-loaded', () => {
    const f = inspectSqliteImages('boot', deps({ keys: [NODE(VI), NODE(PA)] }));
    assert.equal(f.reason, 'second-copy-loaded');
  });
  it('a .node outside any build/Release layout plus vi is second-copy-loaded', () => {
    const f = inspectSqliteImages('boot', deps({ keys: [NODE(VI), '/elsewhere/copy/better_sqlite3.node'] }));
    assert.equal(f.reason, 'second-copy-loaded');
    assert.equal(f.loadedCopies.length, 2);
  });
  it('pa lib present, seam absent, different copy is pa-build-predates-fix', () => {
    const f = inspectSqliteImages(
      'boot',
      deps({
        keys: [DB(VI)],
        resolvePaCopy: () => PA,
        existsSync: (p) => p.replace(/\\/g, '/').endsWith('/pa/dist/src/lib'),
      }),
    );
    assert.equal(f.reason, 'pa-build-predates-fix');
    assert.equal(f.split, true);
  });
  it('same but pa copy equals vi copy is ok', () => {
    const f = inspectSqliteImages(
      'boot',
      deps({ keys: [DB(VI)], resolvePaCopy: () => VI, existsSync: (p) => p.replace(/\\/g, '/').endsWith('/pa/dist/src/lib') }),
    );
    assert.equal(f.reason, 'ok');
  });
  it('pa dist absent is ok', () => {
    const f = inspectSqliteImages('boot', deps({ keys: [DB(VI)], resolvePaCopy: () => PA }));
    assert.equal(f.reason, 'ok');
  });
  it('second-copy outranks pa-build-predates-fix', () => {
    const f = inspectSqliteImages(
      'boot',
      deps({
        keys: [DB(VI), DB(PA)],
        resolvePaCopy: () => PA,
        existsSync: (p) => p.replace(/\\/g, '/').endsWith('/pa/dist/src/lib'),
      }),
    );
    assert.equal(f.reason, 'second-copy-loaded');
  });
  it('a \\\\?\\ long-path image normalizes to its package dir', () => {
    const f = inspectSqliteImages(
      'boot',
      deps({ keys: ['\\\\?\\D:\\x\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node', 'D:\\x\\node_modules\\better-sqlite3\\lib\\database.js'] }),
    );
    assert.deepEqual(f.loadedCopies, ['D:\\x\\node_modules\\better-sqlite3']);
    assert.equal(f.reason, 'ok');
  });
});

function runGuardChild(twoCopies: boolean): { reason: string; copies: number } {
  const dir = mkdtempSync(join(tmpdir(), 'vi-sqlite-g2-'));
  try {
    const script = `
      import { createRequire } from 'node:module';
      import { mkdirSync, copyFileSync } from 'node:fs';
      import { join, dirname } from 'node:path';
      const { inspectSqliteImages } = await import(${JSON.stringify(GUARD_URL)});
      const { openSqliteDb } = await import(${JSON.stringify(pathToFileURL(join(VI_DIST, 'sqlite-driver.js')).href)});
      const a = openSqliteDb(':memory:');
      if (${twoCopies}) {
        const req = createRequire(${JSON.stringify(join(VI_ROOT, 'package.json'))});
        const pkg = dirname(req.resolve('better-sqlite3/package.json'));
        const dest = join(${JSON.stringify(dir)}, 'better-sqlite3', 'build', 'Release');
        mkdirSync(dest, { recursive: true });
        const copy = join(dest, 'better_sqlite3.node');
        copyFileSync(join(pkg, 'build', 'Release', 'better_sqlite3.node'), copy);
        const Ctor = req('better-sqlite3');
        const b = new Ctor(':memory:', { nativeBinding: copy });
        b.close();
      }
      const f = inspectSqliteImages('engine-loaded', { repoRoot: ${JSON.stringify(REPO_ROOT)}, platform: 'linux', resolvePaCopy: () => null });
      a.close();
      console.log(JSON.stringify({ reason: f.reason, copies: f.loadedCopies.length }));
    `;
    const file = join(dir, 'child.mjs');
    writeFileSync(file, script);
    const out = execFileSync(process.execPath, [file], { encoding: 'utf8', windowsHide: true });
    return JSON.parse(out.trim().split('\n').pop() ?? '{}') as { reason: string; copies: number };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('sqlite guard real measurement (G2)', () => {
  it('a second native image on a real require.cache is second-copy-loaded', () => {
    const r = runGuardChild(true);
    assert.equal(r.reason, 'second-copy-loaded');
    assert.equal(r.copies, 2);
  });
  it('a sibling with one copy is ok', () => {
    const r = runGuardChild(false);
    assert.equal(r.reason, 'ok');
    assert.equal(r.copies, 1);
  });
});

describe('sqlite guard alert (G3, G4, G5)', () => {
  function fakeSpawn(calls: unknown[][]): never {
    return ((...args: unknown[]) => {
      calls.push(args);
      return { on() { return this; }, unref() { /* noop */ } };
    }) as never;
  }

  it('G3: split spawns pa notify once with the exact argv, never twice', () => {
    const root = mkdtempSync(join(tmpdir(), 'vi-sqlite-g3-'));
    try {
      mkdirSync(join(root, 'pa', 'dist', 'bin'), { recursive: true });
      writeFileSync(join(root, 'pa', 'dist', 'bin', 'pa.js'), '');
      const calls: unknown[][] = [];
      const lines: string[] = [];
      const alertState = { alerted: false };
      const base = {
        repoRoot: root,
        platform: 'linux' as const,
        viPackageDir: () => VI,
        cacheKeys: () => [DB(VI), DB(PA)],
        realpath: (p: string) => p,
        resolvePaCopy: () => PA,
        spawnFn: fakeSpawn(calls),
        log: (l: string) => lines.push(l),
        logError: (l: string) => lines.push(l),
        alertState,
      };
      const f = runSqliteGuard('boot', base);
      assert.equal(f?.reason, 'second-copy-loaded');
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], process.execPath);
      assert.deepEqual(calls[0][1], [
        join(root, 'pa', 'dist', 'bin', 'pa.js'),
        'notify',
        '--subject', SQLITE_SPLIT_ALERT_SUBJECT,
        '--body', SQLITE_SPLIT_ALERT_BODY,
        '--dedup-key', SQLITE_SPLIT_DEDUP_KEY,
        '--severity', 'error',
      ]);
      assert.deepEqual(calls[0][2], { windowsHide: true, stdio: 'ignore' });
      assert.ok(lines.some((l) => l.startsWith('voice-inbox: SQLITE SPLIT HAZARD (boot): second-copy-loaded')));
      runSqliteGuard('engine-loaded', base);
      assert.equal(calls.length, 1, 'one alert per process');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('G3b: no pa build means no spawn and an honest log line', () => {
    const root = mkdtempSync(join(tmpdir(), 'vi-sqlite-g3b-'));
    try {
      const calls: unknown[][] = [];
      const errs: string[] = [];
      runSqliteGuard('boot', {
        repoRoot: root,
        platform: 'linux',
        viPackageDir: () => VI,
        cacheKeys: () => [DB(VI), DB(PA)],
        realpath: (p) => p,
        resolvePaCopy: () => PA,
        spawnFn: fakeSpawn(calls),
        log: () => undefined,
        logError: (l) => errs.push(l),
        alertState: { alerted: false },
      });
      assert.equal(calls.length, 0);
      assert.ok(errs.includes('voice-inbox: sqlite guard could not raise the alert: pa is not built'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('G4: an ok finding logs the ok line and never spawns', () => {
    const calls: unknown[][] = [];
    const lines: string[] = [];
    const f = runSqliteGuard('boot', {
      repoRoot: '/r',
      platform: 'linux',
      viPackageDir: () => VI,
      cacheKeys: () => [DB(VI)],
      realpath: (p) => p,
      resolvePaCopy: () => null,
      spawnFn: fakeSpawn(calls),
      log: (l) => lines.push(l),
      logError: (l) => lines.push(l),
      alertState: { alerted: false },
    });
    assert.equal(f?.reason, 'ok');
    assert.equal(calls.length, 0);
    assert.ok(lines[0].startsWith('voice-inbox: sqlite guard (boot): ok'));
  });

  it('the guard never throws: an internal error is logged and undefined returned', () => {
    const errs: string[] = [];
    const f = runSqliteGuard('boot', {
      repoRoot: '/r',
      platform: 'linux',
      viPackageDir: () => { throw new Error('boom'); },
      logError: (l) => errs.push(l),
    });
    assert.equal(f, undefined);
    assert.deepEqual(errs, ['voice-inbox: sqlite guard (boot) failed: boom']);
  });

  it('G5: exact constants, and the subject is not a log-only alert family', () => {
    assert.equal(SQLITE_SPLIT_DEDUP_KEY, 'sqlite-split-hazard');
    assert.equal(SQLITE_SPLIT_ALERT_SUBJECT, 'The inbox app may lose answers until it is rebuilt');
    assert.equal(
      SQLITE_SPLIT_ALERT_BODY,
      'The inbox app started with two copies of the part that saves your conversations. While it runs like this, some answers can stay stuck on "running" or go missing.\n\nRebuild the assistant, then restart the inbox app. If this message comes back after a rebuild, the install needs repair.',
    );
    const demotion = nodeCreateRequire(import.meta.url)(join(REPO_ROOT, 'pa', 'dist', 'src', 'lib', 'alert-demotion.js')) as {
      isLogOnlyAlertFamily: (s: string) => boolean;
    };
    assert.equal(demotion.isLogOnlyAlertFamily(SQLITE_SPLIT_ALERT_SUBJECT), false);
  });
});

function getFreePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr !== null ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
}

describe('sqlite guard in the real server (VD7)', () => {
  it('the built server logs both guard stages before it listens, with no hazard', async () => {
    const home = mkdtempSync(join(tmpdir(), 'vi-sqlite-vd7-'));
    let proc: ChildProcess | undefined;
    try {
      const voiceDir = join(home, 'voice-inbox');
      mkdirSync(voiceDir, { recursive: true });
      openLedger(join(voiceDir, 'ledger.sqlite')).close();
      const port = await getFreePort();
      proc = spawn(process.execPath, ['dist/server.js'], {
        cwd: VI_ROOT,
        env: {
          ...process.env,
          PA_HOME: home,
          VOICE_INBOX_PORT: String(port),
          VOICE_INBOX_INBOX_TOPIC: '-1001234567890_1',
          VOICE_INBOX_JWT_SECRET: 'vd7-secret',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let err = '';
      proc.stderr?.on('data', (d) => { err += String(d); });
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`server start timeout; stdout=${out} stderr=${err}`)), 20000);
        proc!.stdout?.on('data', (d) => {
          out += String(d);
          if (out.includes('voice-inbox: listening on')) {
            clearTimeout(t);
            resolve();
          }
        });
        proc!.on('exit', (code) => {
          clearTimeout(t);
          reject(new Error(`server exited ${code}; stdout=${out} stderr=${err}`));
        });
      });
      const lines = out.split(/\r?\n/);
      const boot = lines.find((l) => l.startsWith('voice-inbox: sqlite guard (boot): '));
      const engine = lines.find((l) => l.startsWith('voice-inbox: sqlite guard (engine-loaded): '));
      assert.ok(boot, `boot guard line missing:\n${out}`);
      assert.ok(engine, `engine-loaded guard line missing:\n${out}`);
      if (process.platform === 'win32') {
        assert.ok(boot.endsWith('skipped on win32'), boot);
        assert.ok(engine.endsWith('skipped on win32'), engine);
      } else {
        assert.ok(boot.includes('ok — one better-sqlite3 copy'), boot);
        assert.ok(engine.includes('ok — one better-sqlite3 copy'), engine);
      }
      assert.ok(!out.includes('SQLITE SPLIT HAZARD') && !err.includes('SQLITE SPLIT HAZARD'));
      assert.ok(out.indexOf('sqlite guard (engine-loaded)') < out.indexOf('voice-inbox: listening on'));
    } finally {
      if (proc && proc.exitCode === null) {
        proc.removeAllListeners('exit');
        proc.kill();
        await new Promise<void>((r) => { proc!.once('exit', () => r()); setTimeout(r, 2000); });
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
});

