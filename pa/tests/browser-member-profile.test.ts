import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { writeFile } from 'fs/promises';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  ensureBrowserChrome,
  openMemberProfile,
  memberProfileDirectoryName,
  _setBrowserLauncherDepsForTest,
  type BrowserLauncherDeps,
  type CdpPageTarget,
  type ChromeSpawnOptions,
  type EnsureBrowserChromeOptions,
  type BrowserChromeHandle,
  type OpenMemberProfileOptions,
  type MemberProfileResult,
} from '../src/lib/browser-launcher.js';
import { browserEnsureCommand, type BrowserEnsureDeps } from '../src/commands/browser.js';

// See run-exclusive-lock.test.ts — required for direct `node --test` runs
// (npm test sets it via the preload too).
process.env.PA_NOTIFY_DISABLED = '1';

const WS_URL = 'ws://127.0.0.1:9222/devtools/browser/fake-browser-id';
const CHROME_CMDLINE = '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222 --user-data-dir=C:\\profile';
const TENANT = 't-1700000000009';
const PROFILE_DIR = 'C:/pa-home/browser-profile';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  _setBrowserLauncherDepsForTest(null);
  process.exitCode = undefined;
  await cleanup(tempDir);
});

interface MockCalls {
  spawn: Array<{ path: string; args: string[]; opts: ChromeSpawnOptions }>;
  kill: number[];
}

/** Launcher IO fully mocked — no real Chrome, no real processes. Default
 *  posture: /json/version already answers (reuse path), socket-owner
 *  resolution finds nothing. Copied from browser-launcher.test.ts verbatim. */
function makeDeps(overrides: Partial<BrowserLauncherDeps> = {}): { deps: BrowserLauncherDeps; calls: MockCalls } {
  const calls: MockCalls = { spawn: [], kill: [] };
  const deps: BrowserLauncherDeps = {
    fetchVersion: async () => ({ webSocketDebuggerUrl: WS_URL }),
    spawnProcess: (chromePath, args, opts) => {
      calls.spawn.push({ path: chromePath, args, opts });
      return { pid: 4242, unref() {}, on() {} };
    },
    fileExists: () => true,
    isAlive: async () => true,
    cmdline: async () => CHROME_CMDLINE,
    killTree: (pid) => { calls.kill.push(pid); },
    sleep: async () => {},
    cdpOwnerPid: async () => undefined,
    listChromeCmdlines: async () => [],
    ...overrides,
  };
  return { deps, calls };
}

/** Capture console.log lines (the commands' stdout). */
async function captureConsole(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

/** The member dispatch env fixture (wave SPEC §4 common values). */
function memberEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    PA_WORKER_TENANT_ROLE: 'member',
    PA_VOICE_INBOX_TENANT: TENANT,
    PA_VOICE_INBOX_TASK_IDS: 'vi-9a9a9a9a9a9a,vi-9b9b9b9b9b9b',
    PA_MEMBER_SPACE_DIR: join(tempDir, 'spaces', 'members', TENANT),
    ...overrides,
  };
}

interface FakeCdpCalls {
  close: string[];
  activate: string[];
  create: Array<Record<string, unknown>>;
  spawn: Array<{ path: string; args: string[]; opts: ChromeSpawnOptions }>;
}

interface FakeCdp {
  cdpSend: (port: number, method: string, params: Record<string, unknown>) => Promise<any>;
  calls: FakeCdpCalls;
  state: { table: CdpPageTarget[]; defaultContext: string; handOffs: number };
  spawnProcess: (chromePath: string, args: string[], opts: ChromeSpawnOptions) => { pid: number; unref(): void; on(): void };
}

/** An in-test CDP target table standing in for a Chrome run (wave SPEC F1):
 *  the first hand-off opens the marker tab in HERCTX; a later hand-off (the
 *  --open leg) appends the new tab the way Chrome does — a NEW target in her
 *  context — and is recorded as the createTarget the repo does NOT use. */
function makeFakeCdp(init: { table?: CdpPageTarget[]; defaultContext?: string; spawnAddsTarget?: boolean } = {}): FakeCdp {
  const state = {
    table: [...(init.table ?? [])],
    defaultContext: init.defaultContext ?? 'OPCTX',
    handOffs: 0,
  };
  const spawnAddsTarget = init.spawnAddsTarget ?? true;
  const calls: FakeCdpCalls = { close: [], activate: [], create: [], spawn: [] };
  const cdpSend = async (_port: number, method: string, params: Record<string, unknown>): Promise<any> => {
    switch (method) {
      case 'Target.getBrowserContexts':
        return { browserContextIds: [], defaultBrowserContextId: state.defaultContext };
      case 'Target.getTargets':
        return { targetInfos: state.table.map((t) => ({ ...t })) };
      case 'Target.closeTarget': {
        const id = String(params.targetId);
        calls.close.push(id);
        state.table = state.table.filter((t) => t.targetId !== id);
        return {};
      }
      case 'Target.activateTarget': {
        const id = String(params.targetId);
        calls.activate.push(id);
        const hit = state.table.find((t) => t.targetId === id);
        if (hit?.browserContextId) state.defaultContext = hit.browserContextId;
        return {};
      }
      case 'Target.createTarget': {
        calls.create.push({ ...params });
        state.table.push({
          targetId: 'NEW',
          type: 'page',
          url: String(params.url),
          title: '',
          browserContextId: params.browserContextId as string,
        });
        return { targetId: 'NEW' };
      }
      default:
        throw new Error(`unexpected CDP method ${method}`);
    }
  };
  const spawnProcess = (_chromePath: string, args: string[], opts: ChromeSpawnOptions) => {
    calls.spawn.push({ path: _chromePath, args: [...args], opts });
    state.handOffs += 1;
    if (spawnAddsTarget) {
      if (state.handOffs === 1) {
        state.table.push({ targetId: 'MARK', type: 'page', url: args[2], title: '', browserContextId: 'HERCTX' });
      } else {
        calls.create.push({ url: args[2], browserContextId: 'HERCTX' });
        state.table.push({ targetId: 'NEW', type: 'page', url: args[2], title: '', browserContextId: 'HERCTX' });
      }
    }
    return { pid: 9001, unref() {}, on() {} };
  };
  return { cdpSend, calls, state, spawnProcess };
}

function memberProfileDeps(fake: FakeCdp, overrides: Record<string, unknown> = {}): any {
  return {
    fetchVersion: async () => ({ webSocketDebuggerUrl: WS_URL }),
    spawnProcess: fake.spawnProcess,
    fileExists: () => true,
    sleep: async () => {},
    nonce: () => 'abc123abc123',
    cdpSend: fake.cdpSend,
    ...overrides,
  };
}

/** OP1 lives in the operator's context, HER1 in hers. */
const OP_PAGE: CdpPageTarget = { targetId: 'OP1', type: 'page', url: 'https://bank.example/', title: 'Bank', browserContextId: 'OPCTX' };
const HER_PAGE: CdpPageTarget = { targetId: 'HER1', type: 'page', url: 'https://shop.example/', title: 'Shop', browserContextId: 'HERCTX' };

/** Can-fail control helper (NC-C1): only HER tabs, never the operator's. */
function assertOnlyHerTabs(tabs: Array<{ targetId: string }>): void {
  assert.deepEqual(tabs.map((t) => t.targetId).filter((id) => id !== 'MARK'), ['HER1']);
}

/** Can-fail control helper (NC-C2): a member ensure never kills or spawns. */
function assertNoRelaunch(calls: MockCalls): void {
  assert.deepEqual(calls.kill, [], 'a member ensure must never kill the shared Chrome');
  assert.deepEqual(calls.spawn, [], 'a member ensure must never spawn a Chrome');
}

describe('memberProfileDirectoryName', () => {
  it('BP1: builds PA-Member-<tenant> and refuses anything that is not a tenant id', () => {
    assert.equal(memberProfileDirectoryName(TENANT), 'PA-Member-t-1700000000009');
    for (const bad of ['', 't-../x', 'operator', 't-a/b']) {
      assert.throws(() => memberProfileDirectoryName(bad), `malformed id ${JSON.stringify(bad)} must throw`);
    }
  });
});

describe('openMemberProfile', () => {
  it('BP2: hands off her profile, lists only her tabs, closes the marker, restores the default context', async () => {
    const fake = makeFakeCdp({ table: [OP_PAGE, HER_PAGE], defaultContext: 'OPCTX' });
    const result = await openMemberProfile(
      { port: 9222, profileDir: PROFILE_DIR, tenantId: TENANT },
      memberProfileDeps(fake),
    );

    assert.equal(fake.calls.spawn.length, 1);
    const spawned = fake.calls.spawn[0];
    assert.deepEqual(spawned.args.slice(0, 2), [
      '--user-data-dir=C:/pa-home/browser-profile',
      '--profile-directory=PA-Member-t-1700000000009',
    ]);
    assert.ok(spawned.args[2].startsWith('data:text/html;charset=utf-8,'), 'third arg is the marker data URL');
    assert.ok(spawned.args[2].includes('abc123abc123'), 'the marker carries this call\'s nonce');
    assert.deepEqual(spawned.opts, { detached: true, stdio: 'ignore', windowsHide: false });

    assert.deepEqual(result.tabs, [{ targetId: 'HER1', url: 'https://shop.example/', title: 'Shop' }]);
    assertOnlyHerTabs(result.tabs);
    assert.throws(
      () => assertOnlyHerTabs(fake.state.table.filter((t) => t.type === 'page')),
      'NC-C1: the helper must reject the full page table (it holds the operator tab)',
    );
    assert.deepEqual(fake.calls.close, ['MARK'], 'the marker tab is closed once she has another tab');
    assert.deepEqual(fake.calls.activate, ['OP1'], 'the previous default context is restored');
    assert.equal(result.defaultRestored, true);
    assert.equal(result.profileDirectory, 'PA-Member-t-1700000000009');
    assert.deepEqual(fake.calls.create, [], 'her tabs come from the hand-off, never createTarget');
  });

  it('BP3: first use (no tab of hers yet) keeps the marker tab and closes nothing', async () => {
    const fake = makeFakeCdp({ table: [OP_PAGE], defaultContext: 'OPCTX' });
    const result = await openMemberProfile(
      { port: 9222, profileDir: PROFILE_DIR, tenantId: TENANT },
      memberProfileDeps(fake),
    );
    assert.equal(result.tabs.length, 1);
    assert.equal(result.tabs[0].targetId, 'MARK');
    assert.deepEqual(fake.calls.close, [], 'the only tab of hers must survive');
  });

  it('BP4: --open hands off a second time and waits for the new tab in her context', async () => {
    const fake = makeFakeCdp({ table: [OP_PAGE, HER_PAGE], defaultContext: 'OPCTX' });
    const result = await openMemberProfile(
      { port: 9222, profileDir: PROFILE_DIR, tenantId: TENANT, openUrl: 'https://shop.example/cart' },
      memberProfileDeps(fake),
    );
    assert.equal(fake.calls.spawn.length, 2, 'the address is opened by a second hand-off');
    assert.equal(fake.calls.spawn[1].args[2], 'https://shop.example/cart');
    assert.deepEqual(fake.calls.create, [{ url: 'https://shop.example/cart', browserContextId: 'HERCTX' }]);
    assert.ok(result.tabs.some((t) => t.targetId === 'NEW' && t.url === 'https://shop.example/cart'));
    assert.deepEqual(fake.calls.close, ['MARK']);
  });

  it('BP5: when the default context is already hers, nothing is re-activated', async () => {
    const fake = makeFakeCdp({ table: [OP_PAGE, HER_PAGE], defaultContext: 'HERCTX' });
    const result = await openMemberProfile(
      { port: 9222, profileDir: PROFILE_DIR, tenantId: TENANT },
      memberProfileDeps(fake),
    );
    assert.deepEqual(fake.calls.activate, []);
    assert.equal(result.defaultRestored, false);
  });

  it('BP6: a marker that never appears fails with a plain, path-free message', async () => {
    const fake = makeFakeCdp({ table: [OP_PAGE], defaultContext: 'OPCTX', spawnAddsTarget: false });
    await assert.rejects(
      () => openMemberProfile(
        { port: 9222, profileDir: PROFILE_DIR, tenantId: TENANT, timeoutMs: 50, pollIntervalMs: 1 },
        memberProfileDeps(fake),
      ),
      (err: Error) => {
        assert.match(err.message, /did not open in time/);
        assert.ok(!err.message.includes(':/'), 'no path text in the refusal');
        assert.ok(!err.message.includes('\\'), 'no path text in the refusal');
        return true;
      },
    );
  });
});

describe('ensureBrowserChrome noRelaunch (member aid)', () => {
  it('BP7: a mode mismatch never relaunches the shared Chrome; without the flag it still does (NC-C2)', async () => {
    await writeFile(join(tempDir, 'browser-chrome.pid'), JSON.stringify({ pid: 4242, port: 9222 }), 'utf8');
    const { deps, calls } = makeDeps({ cmdline: async () => CHROME_CMDLINE + ' --headless=new' });
    const handle = await ensureBrowserChrome(
      { port: 9222, profileDir: join(tempDir, 'browser-profile'), mode: 'headed', noRelaunch: true } as EnsureBrowserChromeOptions,
      deps,
    );
    assert.equal(handle.mode, 'headless');
    assert.equal(handle.modeOverride, true);
    assert.equal(handle.startedByUs, false);
    assertNoRelaunch(calls);

    // NC-C2: the same setup WITHOUT noRelaunch reaches stopBrowserChrome.
    const control = makeDeps({ cmdline: async () => CHROME_CMDLINE + ' --headless=new' });
    await ensureBrowserChrome(
      { port: 9222, profileDir: join(tempDir, 'browser-profile'), mode: 'headed' },
      control.deps,
    );
    assert.deepEqual(control.calls.kill, [4242], 'control run: the mismatched Chrome IS stopped');
    assert.throws(() => assertNoRelaunch(control.calls), 'assertNoRelaunch must not certify a kill');
  });
});

describe('pa browser ensure — member branch', () => {
  function makeSpies() {
    const ensureCalls: EnsureBrowserChromeOptions[] = [];
    const openCalls: OpenMemberProfileOptions[] = [];
    const ensureSpy = async (opts: EnsureBrowserChromeOptions): Promise<BrowserChromeHandle> => {
      ensureCalls.push(opts);
      return { endpoint: 'http://127.0.0.1:9222', port: opts.port, startedByUs: false, mode: 'headed' };
    };
    const openSpy = async (opts: OpenMemberProfileOptions): Promise<MemberProfileResult> => {
      openCalls.push(opts);
      return {
        profileDirectory: 'PA-Member-t-1700000000009',
        browserContextId: 'HERCTX',
        tabs: [{ targetId: 'HER1', url: 'https://shop.example/', title: 'Shop' }],
        defaultRestored: true,
      };
    };
    return { ensureCalls, openCalls, ensureSpy, openSpy };
  }

  const loadConfigFn = async () => ({ browser: { cdp_port: 9222 } });

  it('BP8: ensures headed with noRelaunch, then opens her profile and prints one JSON line', async () => {
    const spies = makeSpies();
    const deps: BrowserEnsureDeps = {
      env: memberEnv(),
      ensure: spies.ensureSpy,
      openProfile: spies.openSpy,
      loadConfigFn,
    };
    const lines = await captureConsole(() => browserEnsureCommand(['--headless'], deps));

    assert.deepEqual(spies.ensureCalls, [
      { port: 9222, profileDir: join(tempDir, 'browser-profile'), mode: 'headed', noRelaunch: true },
    ]);
    assert.deepEqual(spies.openCalls, [
      { port: 9222, profileDir: join(tempDir, 'browser-profile'), tenantId: TENANT },
    ]);
    const out = JSON.parse(lines[lines.length - 1]);
    assert.deepEqual(out, {
      ok: true,
      profile: 'PA-Member-t-1700000000009',
      port: 9222,
      tabs: [{ targetId: 'HER1', url: 'https://shop.example/', title: 'Shop' }],
    });
  });

  it('BP9: refusals never reach the browser, and an http(s) --open passes through', async () => {
    const cases: Array<{ args: string[]; env: Record<string, string | undefined> }> = [
      { args: ['--port', '9333'], env: memberEnv() },
      { args: [], env: memberEnv({ PA_VOICE_INBOX_TENANT: undefined }) },
      { args: ['--open', 'file:///C:/Users/x/secrets.env'], env: memberEnv() },
      { args: ['--open', 'javascript:alert(1)'], env: memberEnv() },
    ];
    for (const c of cases) {
      const spies = makeSpies();
      await captureConsole(() => browserEnsureCommand(c.args, {
        env: c.env,
        ensure: spies.ensureSpy,
        openProfile: spies.openSpy,
        loadConfigFn,
      }));
      assert.equal(process.exitCode, 2, `args ${JSON.stringify(c.args)} must be refused`);
      assert.equal(spies.ensureCalls.length, 0, 'refusal must not ensure Chrome');
      assert.equal(spies.openCalls.length, 0, 'refusal must not open her profile');
      process.exitCode = undefined;
    }

    const spies = makeSpies();
    await captureConsole(() => browserEnsureCommand(['--open', 'https://shop.example/'], {
      env: memberEnv(),
      ensure: spies.ensureSpy,
      openProfile: spies.openSpy,
      loadConfigFn,
    }));
    assert.equal(process.exitCode, undefined);
    assert.equal(spies.openCalls.length, 1);
    assert.equal(spies.openCalls[0].openUrl, 'https://shop.example/');
  });

  it('BP11: a member --open refuses loopback, private and link-local addresses; a public address is accepted', async () => {
    const refused = [
      'http://127.0.0.1:9222/json',
      'http://127.1.2.3/',
      'http://localhost:8787/',
      'http://app.localhost/',
      'http://0.0.0.0:80/',
      'http://[::1]:9222/json',
      'http://[::]/',
      'http://10.0.0.5/',
      'http://172.16.0.1/',
      'http://172.31.255.1/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[fd00::1]/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://[febf::1]/',
      'http://100.64.0.1/',
      'http://100.127.255.254/',
      'http://printer.local/',
      'http://intranet/',
    ];
    for (const url of refused) {
      const spies = makeSpies();
      const errors: string[] = [];
      const origErr = console.error;
      console.error = (...a: unknown[]) => { errors.push(a.join(' ')); };
      try {
        await captureConsole(() => browserEnsureCommand(['--open', url], {
          env: memberEnv(),
          ensure: spies.ensureSpy,
          openProfile: spies.openSpy,
          loadConfigFn,
        }));
      } finally {
        console.error = origErr;
      }
      assert.equal(process.exitCode, 2, `${url} must be refused`);
      assert.match(errors.join('\n'), /--open takes a web address/, `${url} uses the usual refusal text`);
      assert.equal(spies.ensureCalls.length, 0, `${url}: refusal must not ensure Chrome`);
      assert.equal(spies.openCalls.length, 0, `${url}: refusal must not open her profile`);
      process.exitCode = undefined;
    }

    for (const url of ['https://example.com/', 'http://172.32.0.1/', 'https://localhost.example.com/', 'http://100.128.0.1/', 'http://[2606:4700::1111]/', 'https://local.example.com/']) {
      const spies = makeSpies();
      await captureConsole(() => browserEnsureCommand(['--open', url], {
        env: memberEnv(),
        ensure: spies.ensureSpy,
        openProfile: spies.openSpy,
        loadConfigFn,
      }));
      assert.equal(process.exitCode, undefined, `${url} must be accepted`);
      assert.equal(spies.openCalls[0]?.openUrl, url);
    }
  });

  it('BP10: a headless shared Chrome prints ok:false and opens nothing', async () => {
    const openCalls: OpenMemberProfileOptions[] = [];
    const deps: BrowserEnsureDeps = {
      env: memberEnv(),
      ensure: async (opts) => ({ endpoint: 'http://127.0.0.1:9222', port: opts.port, startedByUs: false, mode: 'headless' }),
      openProfile: async (opts) => { openCalls.push(opts); throw new Error('must not be called'); },
      loadConfigFn,
    };
    const lines = await captureConsole(() => browserEnsureCommand([], deps));
    const out = JSON.parse(lines[lines.length - 1]);
    assert.equal(out.ok, false);
    assert.equal(process.exitCode, 1);
    assert.equal(openCalls.length, 0, 'a windowless browser is not opened');
  });
});
