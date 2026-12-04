// Win32 npm-bin spawn safety for wingman_cutover.mjs (OG-1 verify V2 blocker).
// npm installs global commands as .cmd shims on Windows; Node 22 execFile
// cannot spawn them (extensionless → ENOENT; explicit .cmd → EINVAL). The
// cutover script must resolve the real JS entry (npm root -g → package.json
// bin) and run it under this Node. There is NO shell fallback — cmd.exe
// strips the quotes from `claude mcp add-json` JSON argv (OG-1 blocker #3),
// so unresolvable commands pass through as a plain exec and the claude mcp
// calls are exit-code gated. Tests run the REAL doctor through the fixed path.
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';

// dist/tests -> dist -> pa -> repo. Never a literal path (RO-4).
const REPO_DIR = resolve(__dirname, '..', '..', '..');
const SCRIPT = join(REPO_DIR, 'pa', 'scripts', 'wingman_cutover.mjs');

const WIN32 = process.platform === 'win32';
// The apply/rollback refusal tests load the wingman package (same gate as
// wingman-cutover.test.ts, keyed on the dist's registrations.js).
const distReady =
  !!process.env.WINGMAN_DIST_DIR && existsSync(join(process.env.WINGMAN_DIST_DIR, 'src', 'cli', 'registrations.js'));

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  enoent: boolean;
}
type ExecFn = (cmd: string, args: string[], opts?: object) => Promise<ExecResult>;

interface CutoverModule {
  resolveWin32BinScript: (cmd: string, npmRoot?: () => string) => Promise<string | null>;
  execTool: (exec: ExecFn, cmd: string, args: string[]) => Promise<ExecResult>;
  defaultRunDoctor: (client: string, exec?: ExecFn) => Promise<any>;
  snapshot: (client: string, deps?: object) => Promise<any>;
  apply: (client: string, id: string, approved?: string, deps?: object) => Promise<any>;
  rollback: (client: string, id: string, approved?: string, deps?: object) => Promise<any>;
}

// CommonJS-compiled tests cannot top-level await; load lazily like
// wingman-cutover.test.ts does in its before() hook.
let cutoverPromise: Promise<CutoverModule> | null = null;
function loadCutover(): Promise<CutoverModule> {
  if (!cutoverPromise) cutoverPromise = import(pathToFileURL(SCRIPT).href) as Promise<CutoverModule>;
  return cutoverPromise;
}

// Fake global npm root (win32 only): CI runners have no jev-browser-wingman
// install, but the spawn-safety tests need a global-root layout to resolve
// against. `npm root -g` honors npm_config_prefix, so a temp prefix with
// <prefix>/node_modules/jev-browser-wingman/{package.json,dist/main.js} gives
// the REAL resolution (wingman_cutover.mjs resolveWin32BinScript → bin map →
// real .js file) something true-to-life to read. Saved/ restored around the
// whole file so the module's per-command bin cache (win32BinCache) is always
// populated under the fixture.
const FAKE_PREFIX = WIN32 ? mkdtempSync(join(tmpdir(), 'wingman-npmpfx-')) : '';
const FAKE_PKG_DIR = join(FAKE_PREFIX, 'node_modules', 'jev-browser-wingman');
const FAKE_MAIN_JS = join(FAKE_PKG_DIR, 'dist', 'main.js');
let savedNpmPrefix: string | undefined;

before(() => {
  if (!WIN32) return;
  mkdirSync(join(FAKE_PKG_DIR, 'dist'), { recursive: true });
  writeFileSync(
    join(FAKE_PKG_DIR, 'package.json'),
    JSON.stringify({ name: 'jev-browser-wingman', version: '0.0.0-test', bin: { 'jev-browser-wingman': 'dist/main.js' } }),
    'utf8',
  );
  // A real JS entry: the doctor test runs it under this Node through the
  // fixed spawn path and parses its last stdout line as JSON.
  writeFileSync(
    FAKE_MAIN_JS,
    [
      "if (process.argv[2] === 'doctor') {",
      "  console.log(JSON.stringify({ verdict: 'PASS', fixture: true }));",
      '}',
      'process.exit(0);',
      '',
    ].join('\n'),
    'utf8',
  );
  savedNpmPrefix = process.env.npm_config_prefix;
  process.env.npm_config_prefix = FAKE_PREFIX;
});

after(() => {
  if (!WIN32) return;
  if (savedNpmPrefix === undefined) delete process.env.npm_config_prefix;
  else process.env.npm_config_prefix = savedNpmPrefix;
  rmSync(FAKE_PREFIX, { recursive: true, force: true });
});

function realExec(cmd: string, args: string[], opts: object = {}): Promise<ExecResult> {
  return new Promise((res) => {
    execFile(cmd, args, { timeout: 120_000, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      let code = 0;
      if (err) code = typeof err.code === 'number' ? err.code : err.code === 'ENOENT' ? 127 : 1;
      res({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), enoent: !!err && err.code === 'ENOENT' });
    });
  });
}

describe('wingman cutover win32 spawn safety', () => {
  it('resolves the jev-browser-wingman bin to a real JS entry', { skip: !WIN32 }, async () => {
    const script = await (await loadCutover()).resolveWin32BinScript('jev-browser-wingman');
    assert.ok(script, 'jev-browser-wingman did not resolve from the global npm root');
    assert.match(script, /\.js$/, `resolved entry is not a .js file: ${script}`);
    assert.ok(existsSync(script), `resolved entry does not exist: ${script}`);
  });

  it('runs the real doctor through the fixed path and returns a verdict (OG-1 V2)', { skip: !WIN32 }, async () => {
    const report = await (await loadCutover()).defaultRunDoctor('claude');
    assert.ok(!report.error, `doctor errored through the fixed path: ${report.error}`);
    assert.equal(typeof report.verdict, 'string', `no verdict in doctor output: ${JSON.stringify(report).slice(0, 200)}`);
    assert.ok(report.verdict === 'PASS' || report.verdict === 'FAIL', `unexpected verdict: ${report.verdict}`);
  });

  it('returns null for a native (non-npm) command like claude', { skip: !WIN32 }, async () => {
    const script = await (await loadCutover()).resolveWin32BinScript('claude');
    assert.equal(script, null, 'claude is a native exe here; resolving it would be wrong');
  });

  it('known-bad: a nonexistent command errors cleanly, enoent captured', { skip: !WIN32 }, async () => {
    const r = await (await loadCutover()).execTool(realExec, 'definitely-not-a-real-wingman-cmd', ['--x']);
    assert.notEqual(r.code, 0, 'nonexistent command must exit non-zero');
    // plain execFile (no shell) reports the failure as ENOENT on the error
    // object — the same signal runDoctor's wingman-not-installed branch keys on
    assert.equal(r.enoent, true, `spawn failure must be captured as enoent: ${JSON.stringify(r).slice(0, 200)}`);
  });

  it('no shell fallback: argv (quoted JSON) reaches the child verbatim', { skip: !WIN32 }, async () => {
    const seen: Array<{ cmd: string; args: string[]; opts: object | undefined }> = [];
    const spy: ExecFn = async (cmd, args, opts) => {
      seen.push({ cmd, args, opts });
      return { code: 0, stdout: '', stderr: '', enoent: false };
    };
    const json = '{"type":"stdio","command":"npx","args":["-y"],"env":{}}';
    await (await loadCutover()).execTool(spy, 'claude', ['mcp', 'add-json', 'playwright', json, '-s', 'user']);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cmd, 'claude');
    assert.equal(seen[0].args[3], json, 'add-json JSON must reach the child with quotes intact');
    assert.equal(seen[0].opts, undefined, 'execTool must not set shell:true (cmd.exe strips argv quotes)');
  });

  it('resolved npm bin runs under this Node, not through a shell', { skip: !WIN32 }, async () => {
    const seen: Array<{ cmd: string; args: string[] }> = [];
    const spy: ExecFn = async (cmd, args) => {
      seen.push({ cmd, args });
      return { code: 0, stdout: '', stderr: '', enoent: false };
    };
    await (await loadCutover()).execTool(spy, 'jev-browser-wingman', ['doctor', '--json']);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cmd, process.execPath, 'resolved npm bin must run under this Node');
    assert.match(seen[0].args[0], /jev-browser-wingman.+main\.js$/);
    assert.equal(seen[0].args[1], 'doctor');
  });
});

describe('wingman cutover claude mcp exit-code gating', () => {
  let cutover: CutoverModule;
  let baseDir: string;
  let tmpHome: string;
  let wingmanHome: string;
  let profile: string;
  let claudeFile: string;
  let savedEnv: Record<string, string | undefined>;

  before(async () => {
    cutover = await loadCutover();
  });

  beforeEach(() => {
    if (!WIN32 || !distReady) return;
    savedEnv = {};
    for (const k of ['HOME', 'USERPROFILE', 'APPDATA', 'WINGMAN_HOME', 'WINGMAN_DIST_DIR']) savedEnv[k] = process.env[k];
    baseDir = mkdtempSync(join(tmpdir(), 'jevw-w32-'));
    tmpHome = join(baseDir, 'home');
    wingmanHome = join(baseDir, 'wingman-home');
    profile = join(baseDir, 'profile');
    mkdirSync(tmpHome, { recursive: true });
    mkdirSync(wingmanHome, { recursive: true });
    mkdirSync(profile, { recursive: true });
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    process.env.APPDATA = join(tmpHome, 'AppData', 'Roaming');
    process.env.WINGMAN_HOME = wingmanHome;
    writeFileSync(join(wingmanHome, 'config.json'), `${JSON.stringify({ profile_dir: profile, port: 9333 }, null, 2)}\n`);
    claudeFile = join(tmpHome, '.claude.json');
    writeFileSync(
      claudeFile,
      `${JSON.stringify(
        {
          mcpServers: {
            playwright: {
              type: 'stdio',
              command: 'npx',
              args: ['-y', '@playwright/mcp@0.0.80', '--user-data-dir', profile, '--browser', 'chrome'],
              env: {},
            },
          },
        },
        null,
        2,
      )}\n`,
    );
  });

  afterEach(() => {
    if (!WIN32 || !distReady) return;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(baseDir, { recursive: true, force: true });
  });

  function baseDeps(execImpl: ExecFn) {
    const execCalls: Array<{ cmd: string; args: string[] }> = [];
    const exec: ExecFn = async (cmd, args, opts) => {
      execCalls.push({ cmd, args });
      return execImpl(cmd, args, opts);
    };
    return {
      deps: {
        exec,
        listChrome: async () => [],
        connect: async () => ({
          send: async () => ({ cookies: [{ domain: 'a.example', name: 'sid', value: 'v' }] }),
          close: async () => {},
        }),
        runDoctor: async () => ({ verdict: 'PASS' }),
        ensureChrome: async () => ({ ok: true, endpoint: 'http://127.0.0.1:9333', port: 9333, pid: null, startedByUs: false }),
        now: () => '2026-09-22T10:00:00.000Z',
      },
      execCalls,
    };
  }

  const okExec: ExecFn = async () => ({ code: 0, stdout: '', stderr: '', enoent: false });
  const failingExec: ExecFn = async (cmd, args) =>
    cmd === 'claude'
      ? { code: 1, stdout: '', stderr: 'claude mcp failed for test', enoent: false }
      : { code: 0, stdout: '', stderr: '', enoent: false };

  it('fail-first: a failing claude exec makes apply refuse (exit-3 path), config untouched', { skip: !WIN32 || !distReady }, async () => {
    const snap = await cutover.snapshot('claude', baseDeps(okExec).deps);
    const { deps, execCalls } = baseDeps(failingExec);
    const r = await cutover.apply('claude', snap.snapshot, 'operator go', deps);
    assert.ok(r.refused, `apply must refuse on a failed claude exec: ${JSON.stringify(r).slice(0, 200)}`);
    assert.match(r.refused, /^CUTOVER-REFUSED: claude mcp remove playwright failed \(exit 1\)/);
    assert.ok(execCalls.length >= 1, 'the failing exec must have been attempted');
    // the first exec fails, so no add-json may follow and the file stays original
    assert.ok(execCalls.every((c) => !c.args.includes('add-json')), 'no add-json may run after a failed exec');
    const cfg = JSON.parse(readFileSync(claudeFile, 'utf8'));
    assert.equal(cfg.mcpServers.playwright.command, 'npx', 'the playwright entry must be untouched');
  });

  it('fail-first: a failing claude exec makes rollback refuse too', { skip: !WIN32 || !distReady }, async () => {
    const snap = await cutover.snapshot('claude', baseDeps(okExec).deps);
    const { deps } = baseDeps(failingExec);
    const r = await cutover.rollback('claude', snap.snapshot, 'operator go', deps);
    assert.ok(r.refused, `rollback must refuse on a failed claude exec: ${JSON.stringify(r).slice(0, 200)}`);
    assert.match(r.refused, /^CUTOVER-REFUSED: claude mcp remove playwright failed \(exit 1\)/);
  });

  it('claude mcp failure surfaces on stderr-bearing stdout too (detail captured)', { skip: !WIN32 || !distReady }, async () => {
    const snap = await cutover.snapshot('claude', baseDeps(okExec).deps);
    const quietFail: ExecFn = async (cmd) => (cmd === 'claude' ? { code: 127, stdout: '', stderr: '', enoent: true } : { code: 0, stdout: '', stderr: '', enoent: false });
    const { deps } = baseDeps(quietFail);
    const r = await cutover.apply('claude', snap.snapshot, 'operator go', deps);
    assert.ok(r.refused && /exit 127/.test(r.refused), `ENOENT exec must refuse with its code: ${JSON.stringify(r).slice(0, 200)}`);
  });
});
