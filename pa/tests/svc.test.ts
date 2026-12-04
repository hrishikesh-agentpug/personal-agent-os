// W5 WP-2 gate G2.2 — `pa svc`, the D17 verb backend.
//  * injected execFn — every spawn is captured as an argv ARRAY (the
//    no-shell-string contract is only provable at that seam)
//  * `pa svc status` prints all three service rows, honestly
//  * the `bot` service arm died with telegram-elimination WP-07 (2026-11-15):
//    PA-Telegram-Bot retires at WP-12, the verb goes first
//  * `restart voice-inbox` stops via stop_server.ps1 then fires the hidden
//    VBS launcher as an argv array (never a synchronous run_server.ps1 — its
//    45 s bind-confirm outlives the 30 s exec budget and the kill loses
//    server.lock; the W5 deep-recheck fix)
//  * `start voice-inbox` ALWAYS fires the launcher — its live-node+staleness
//    gate is stricter than svcStatus's pid check, so a client-side
//    "already running" shortcut could suppress the self-heal (pass-2 fix)
//  * unknown name ⇒ exit 2 + the allowlist
//  * relay stop is a VERIFIED-HOLDER kill: lock pid + live + command line
//    containing relay_poller.mjs before any taskkill argv is issued

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import {
  svcCommand, SVC_NAMES,
  type SvcDeps, type SvcExecFn,
} from '../src/commands/svc.js';
import { scheduledTaskName } from '../src/scheduler.js';
import { viLaunchdLabel, viLaunchdPlistPath, viServerWrapperPath, relayLaunchdLabel } from '../src/lib/launchd.js';

interface ExecCall { file: string; args: readonly string[] }

let homes: string[] = [];

function trackedHome(): string {
  const h = mkdtempSync(join(tmpdir(), 'pa-svc-home-'));
  homes.push(h);
  return h;
}

function makeDeps(home: string, over: Partial<SvcDeps> = {}): {
  deps: SvcDeps;
  calls: ExecCall[];
  outLines: string[];
  errLines: string[];
} {
  const calls: ExecCall[] = [];
  const outLines: string[] = [];
  const errLines: string[] = [];
  const execFn: SvcExecFn = (file, args) => {
    calls.push({ file, args });
    // schtasks /query answers a Ready CSV row unless the test overrides.
    if (file === 'schtasks' && args[0] === '/query') {
      return `"${String(args[2])}","9/28/2026 6:00:00 AM","Ready"\n`;
    }
    return '';
  };
  const deps: SvcDeps = {
    execFn,
    paHomeDir: home,
    scriptsDir: join(home, 'vi-scripts'),
    isAliveFn: () => false,
    platform: 'win32',
    out: (l) => outLines.push(l),
    err: (l) => errLines.push(l),
    ...over,
  };
  return { deps, calls, outLines, errLines };
}

beforeEach(() => { homes = []; });
afterEach(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

describe('pa svc — D17 map', () => {
  it('status prints all three service rows and exits 0', async () => {
    const home = trackedHome();
    const { deps, outLines } = makeDeps(home);
    const code = await svcCommand(['status'], deps);
    assert.equal(code, 0);
    const body = outLines.join('\n');
    assert.match(body, /^SERVICE\s+STATUS/m);
    for (const name of SVC_NAMES) {
      assert.match(body, new RegExp(`^${name}\\s+`, 'm'), `missing row for ${name}`);
    }
    // Honest state: no locks + Ready task ⇒ "stopped (no live lock; task Ready)" rows.
    assert.match(body, /voice-inbox\s+stopped \(no live lock; task Ready\)/);
    // WP-07: the bot row is gone from the allowlist entirely.
    assert.doesNotMatch(body, /^bot\s+/m);
  });

  it('status names a live lock pid as running', async () => {
    const home = trackedHome();
    mkdirSync(join(home, 'voice-inbox'), { recursive: true });
    writeFileSync(join(home, 'voice-inbox', 'server.lock'), '{"pid":4321,"ts":1}');
    const { deps, outLines } = makeDeps(home, { isAliveFn: (pid) => pid === 4321 });
    const code = await svcCommand(['status', 'voice-inbox'], deps);
    assert.equal(code, 0);
    assert.match(outLines.join('\n'), /voice-inbox\s+running \(pid 4321; task Ready\)/);
  });

  it('status reads a BOM-prefixed lock and a bare-pid catchup lock', async () => {
    const home = trackedHome();
    mkdirSync(join(home, 'voice-inbox'), { recursive: true });
    // PS5.1 `Set-Content -Encoding utf8` prepends a UTF-8 BOM — the parse
    // must strip it or a live server reports "stopped" (caught live).
    writeFileSync(join(home, 'voice-inbox', 'server.lock'), '﻿{"pid":4321,"ts":1}');
    writeFileSync(join(home, 'catchup-loop.lock'), '5632\n');
    const { deps, outLines } = makeDeps(home, { isAliveFn: (pid) => pid === 4321 || pid === 5632 });
    const code = await svcCommand(['status'], deps);
    assert.equal(code, 0);
    const body = outLines.join('\n');
    assert.match(body, /voice-inbox\s+running \(pid 4321; task Ready\)/);
    assert.match(body, /catchup\s+running \(pid 5632; task Ready\)/);
  });

  it('stop bot ⇒ unknown service (the arm is gone — WP-07)', async () => {
    const home = trackedHome();
    const { deps, errLines, calls } = makeDeps(home);
    const code = await svcCommand(['stop', 'bot'], deps);
    assert.equal(code, 2);
    // An unknown NAME on an op path answers the USAGE line (the allowlist
    // without `bot`), never an exec.
    assert.match(errLines[0], /Usage: pa svc/);
    assert.match(errLines.join('\n'), /services: voice-inbox, relay, catchup/);
    assert.doesNotMatch(errLines.join('\n'), /services: bot,/);
    // Refused BEFORE any exec — a dead name never reaches an op.
    assert.equal(calls.length, 0);
  });

  it('restart voice-inbox stops via stop_server.ps1 then fires run-server-hidden.vbs', async () => {
    const home = trackedHome();
    const scripts = join(home, 'vi-scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'stop_server.ps1'), '# stub');
    writeFileSync(join(scripts, 'run-server-hidden.vbs'), "' stub");
    const { deps, calls, outLines } = makeDeps(home, { scriptsDir: scripts });
    const code = await svcCommand(['restart', 'voice-inbox'], deps);
    assert.equal(code, 0);
    // Two argv calls, in order: the verified stop, then the fire-and-forget
    // launcher — never a synchronous run_server.ps1 (its ≤45 s bind-confirm
    // outlives the exec budget; killing it mid-confirm loses server.lock).
    assert.equal(calls.length, 2);
    assert.equal(calls[0].file, 'powershell');
    assert.deepEqual([...calls[0].args], [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, 'stop_server.ps1'),
    ]);
    assert.equal(calls[1].file, 'wscript');
    assert.deepEqual([...calls[1].args], [join(scripts, 'run-server-hidden.vbs')]);
    assert.match(outLines.join('\n'), /relaunch triggered.*server\.lock/s);
    // Every arg is a discrete array element — the no-shell-interpolation proof.
    for (const c of calls) for (const a of c.args) assert.equal(typeof a, 'string');
  });

  it('start voice-inbox fires the launcher even on a live holder — its liveness gate is stricter (live NODE check) and decides', async () => {
    const home = trackedHome();
    const scripts = join(home, 'vi-scripts');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(join(home, 'voice-inbox'), { recursive: true });
    writeFileSync(join(scripts, 'run-server-hidden.vbs'), "' stub");
    writeFileSync(join(home, 'voice-inbox', 'server.lock'), '{"pid":4321,"ts":1}');
    const { deps, calls, outLines } = makeDeps(home, { scriptsDir: scripts, isAliveFn: (pid) => pid === 4321 });
    const code = await svcCommand(['start', 'voice-inbox'], deps);
    assert.equal(code, 0);
    // Pass-2 fix: NO client-side "already running" short-circuit — svcStatus
    // checks only pid liveness; a foreign pid reusing the lock pid would make
    // that a lie that suppresses the VBS's stricter live-node gate.
    const launches = calls.filter((c) => c.file === 'wscript');
    assert.equal(launches.length, 1);
    assert.deepEqual([...launches[0].args], [join(scripts, 'run-server-hidden.vbs')]);
    assert.match(outLines.join('\n'), /relaunch triggered.*server\.lock/s);
  });

  it('start voice-inbox on a dead holder fires only the launcher', async () => {
    const home = trackedHome();
    const scripts = join(home, 'vi-scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'run-server-hidden.vbs'), "' stub");
    const { deps, calls } = makeDeps(home, { scriptsDir: scripts });
    const code = await svcCommand(['start', 'voice-inbox'], deps);
    assert.equal(code, 0);
    const launches = calls.filter((c) => c.file === 'wscript');
    assert.equal(launches.length, 1);
    assert.deepEqual([...launches[0].args], [join(scripts, 'run-server-hidden.vbs')]);
    // No synchronous powershell script ran at all.
    assert.equal(calls.filter((c) => c.file === 'powershell').length, 0);
  });

  it('stop voice-inbox invokes stop_server.ps1', async () => {
    const home = trackedHome();
    const scripts = join(home, 'vi-scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'stop_server.ps1'), '# stub');
    const { deps, calls, outLines } = makeDeps(home, { scriptsDir: scripts });
    const code = await svcCommand(['stop', 'voice-inbox'], deps);
    assert.equal(code, 0);
    assert.deepEqual([...calls[0].args], [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, 'stop_server.ps1'),
    ]);
    assert.match(outLines.join('\n'), /watchdog re-raises/);
  });

  it('unknown service ⇒ exit 2 + allowlist', async () => {
    const home = trackedHome();
    const { deps, errLines } = makeDeps(home);
    const code = await svcCommand(['restart', 'bogus'], deps);
    assert.equal(code, 2);
    assert.match(errLines.join('\n'), /services: voice-inbox, relay, catchup/);
  });

  it('status on an unknown name ⇒ exit 2 + allowlist', async () => {
    const home = trackedHome();
    const { deps, errLines } = makeDeps(home);
    const code = await svcCommand(['status', 'bogus'], deps);
    assert.equal(code, 2);
    assert.match(errLines.join('\n'), /services: voice-inbox, relay, catchup/);
  });

  it('relay stop is a verified-holder kill — cmdline proof precedes taskkill', async () => {
    const home = trackedHome();
    mkdirSync(join(home, 'voice-inbox'), { recursive: true });
    writeFileSync(join(home, 'voice-inbox', 'relay-poller.lock'), '{"pid":7777,"ts":1}');
    let alive = true;
    const calls: ExecCall[] = [];
    const { deps } = makeDeps(home, {
      isAliveFn: () => alive,
      execFn: (file, args) => {
        calls.push({ file, args });
        if (file === 'powershell') {
          return 'node "C:\\example repo\\projects\\voice-inbox\\scripts\\relay_poller.mjs"\n';
        }
        if (file === 'taskkill') {
          alive = false; // the graceful kill lands
          return '';
        }
        return '';
      },
    });
    const code = await svcCommand(['stop', 'relay'], deps);
    assert.equal(code, 0);
    // Order: Get-CimInstance proof FIRST, then taskkill argv — never blind.
    const psIdx = calls.findIndex((c) => c.file === 'powershell');
    const killIdx = calls.findIndex((c) => c.file === 'taskkill');
    assert.ok(psIdx !== -1 && killIdx !== -1, 'expected a cim probe then a taskkill');
    assert.ok(psIdx < killIdx, 'command-line proof must precede the kill');
    assert.match(calls[psIdx].args.join(' '), /Win32_Process -Filter "ProcessId=7777"/);
    assert.deepEqual([...calls[killIdx].args], ['/PID', '7777']);
  });

  it('relay stop refuses when the lock pid is not provably the poller', async () => {
    const home = trackedHome();
    mkdirSync(join(home, 'voice-inbox'), { recursive: true });
    writeFileSync(join(home, 'voice-inbox', 'relay-poller.lock'), '{"pid":8888,"ts":1}');
    const calls: ExecCall[] = [];
    const { deps } = makeDeps(home, {
      isAliveFn: () => true,
      execFn: (file, args) => {
        calls.push({ file, args });
        return file === 'powershell' ? 'C:\\Windows\\System32\\svchost.exe\n' : '';
      },
    });
    const code = await svcCommand(['stop', 'relay'], deps);
    assert.equal(code, 1);
    assert.equal(calls.filter((c) => c.file === 'taskkill').length, 0, 'must never kill an unproven pid');
  });

  it('catchup ops ride schtasks argv verbatim', async () => {
    const home = trackedHome();
    const { deps, calls } = makeDeps(home);
    const code = await svcCommand(['restart', 'catchup'], deps);
    assert.equal(code, 0);
    const tn = scheduledTaskName('PA-Catchup'); // same resolver svc.ts uses
    assert.deepEqual(calls.map((c) => [c.file, ...c.args].join(' ')), [
      `schtasks /end /tn ${tn}`,
      `schtasks /run /tn ${tn}`,
    ]);
  });

  it('voice-inbox ops query the scheduledTaskName-derived task name (sync registers the derived name)', async () => {
    const home = trackedHome();
    const prevPaHome = process.env.PA_HOME;
    process.env.PA_HOME = home; // non-default ⇒ scheduledTaskName hash-suffixes
    try {
      const { deps, calls } = makeDeps(home);
      const code = await svcCommand(['status', 'voice-inbox'], deps);
      assert.equal(code, 0);
      const tn = scheduledTaskName('PA-VoiceInbox-Server'); // same resolver svc.ts uses
      assert.notEqual(tn, 'PA-VoiceInbox-Server',
        'precondition: a non-default PA_HOME must hash-suffix the name, else this test cannot discriminate');
      const query = calls.find((c) => c.file === 'schtasks');
      assert.ok(query, 'expected a schtasks /query call');
      assert.deepEqual([...query.args], ['/query', '/tn', tn, '/fo', 'csv', '/nh']);
    } finally {
      if (prevPaHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevPaHome;
    }
  });

  it('restart bot ⇒ unknown service (the arm is gone — WP-07)', async () => {
    const home = trackedHome();
    const { deps, errLines, calls } = makeDeps(home);
    const code = await svcCommand(['restart', 'bot'], deps);
    assert.equal(code, 2);
    assert.match(errLines[0], /Usage: pa svc/);
    assert.match(errLines.join('\n'), /services: voice-inbox, relay, catchup/);
    assert.equal(calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// WP-05 — POSIX arms (spike G5): darwin gets the launchd voice-inbox arm,
// every POSIX gets the crontab+lock catchup arm, all other POSIX services
// report the honest unsupported line. Part A below compiles against the
// pre-WP-05 dep surface (run-level red); Part B uses the new seams.
// The label is scheduledTaskName-derived — it hash-suffixes under a non-
// default PA_HOME, so every assertion tolerates the `-<8hex>` tail.
// ---------------------------------------------------------------------------

const VI_LABEL_RE = 'com\\.pa\\.voice-inbox(-[0-9a-f]{8})?';

function darwinExec(calls: ExecCall[], launchctlStdout: string | null): SvcExecFn {
  return (file, args) => {
    calls.push({ file, args });
    if (file === 'id') return '501\n';
    if (file === 'launchctl') {
      if (launchctlStdout === null) throw new Error('Could not find service "com.pa.voice-inbox" in domain for gui/501');
      return launchctlStdout;
    }
    return '';
  };
}

describe('pa svc — POSIX arms', () => {
  it('darwin: status voice-inbox reads `launchctl print` pid+state', async () => {
    const home = trackedHome();
    const calls: ExecCall[] = [];
    const { deps, outLines } = makeDeps(home, {
      platform: 'darwin',
      isAliveFn: (pid) => pid === 1234,
      execFn: darwinExec(calls, 'pid = 1234\nstate = running\n'),
    });
    const code = await svcCommand(['status', 'voice-inbox'], deps);
    assert.equal(code, 0);
    assert.match(outLines.join('\n'), new RegExp(`voice-inbox\\s+running \\(pid 1234; launchd ${VI_LABEL_RE}\\)`));
    const print = calls.find((c) => c.file === 'launchctl' && c.args[0] === 'print');
    assert.ok(print, 'expected a launchctl print call');
    assert.match(print.args[1] ?? '', new RegExp(`^gui/501/${VI_LABEL_RE}$`));
    assert.equal(calls.filter((c) => c.file === 'schtasks').length, 0, 'no schtasks on darwin');
  });

  it('darwin: status voice-inbox reports not installed when launchctl print fails', async () => {
    const home = trackedHome();
    const calls: ExecCall[] = [];
    const { deps, outLines } = makeDeps(home, {
      platform: 'darwin',
      isAliveFn: () => false,
      execFn: darwinExec(calls, null),
    });
    const code = await svcCommand(['status', 'voice-inbox'], deps);
    assert.equal(code, 0);
    assert.match(outLines.join('\n'), /voice-inbox\s+not installed/);
  });

  it('darwin: stop voice-inbox issues launchctl bootout', async () => {
    const home = trackedHome();
    const calls: ExecCall[] = [];
    const { deps, outLines } = makeDeps(home, {
      platform: 'darwin',
      execFn: darwinExec(calls, 'pid = 1234\nstate = running\n'),
    });
    const code = await svcCommand(['stop', 'voice-inbox'], deps);
    assert.equal(code, 0);
    const bootout = calls.find((c) => c.file === 'launchctl' && c.args[0] === 'bootout');
    assert.ok(bootout, 'expected a launchctl bootout call');
    assert.match(bootout.args[1] ?? '', new RegExp(`^gui/501/${VI_LABEL_RE}$`));
    assert.match(outLines.join('\n'), /plist kept/i);
  });

  // WP-11 (cloud-gateway): the darwin relay arm — a LaunchAgent twin of the
  // voice-inbox arm. The label base is com.pa.voice-inbox-relay, hash-suffixed
  // under a non-default PA_HOME like every scheduledTaskName-derived name.
  const RELAY_LABEL_RE = 'com\\.pa\\.voice-inbox-relay(-[0-9a-f]{8})?';

  /** Part-A-local PA_HOME twin (Part B's withPaHome lives in another
   *  describe — per-describe helper copies drift, so this one stays local). */
  async function withPaHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.PA_HOME;
    process.env.PA_HOME = home;
    try { return await fn(); } finally {
      if (prev === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prev;
    }
  }

  it('darwin: start relay bootstraps the relay LaunchAgent', async () => {
    const home = trackedHome();
    const userHome = trackedHome();
    mkdirSync(join(home, 'voice-inbox'), { recursive: true });
    writeFileSync(join(home, 'voice-inbox', 'relay.json'), '{"worker_base_url":"https://relay.example"}');
    const pollerJs = join(home, 'poller-stub', 'relay_poller.mjs');
    mkdirSync(dirname(pollerJs), { recursive: true });
    writeFileSync(pollerJs, '// stub poller\n');
    const calls: ExecCall[] = [];
    await withPaHome(home, async () => {
      const { deps, outLines } = makeDeps(home, {
        platform: 'darwin',
        userHomeDir: userHome,
        relayPollerJsPath: pollerJs,
        execFn: darwinExec(calls, ''),
      } as Partial<SvcDeps>);
      const code = await svcCommand(['start', 'relay'], deps);
      assert.equal(code, 0);
      const boot = calls.filter((c) => c.file === 'launchctl' && c.args[0] === 'bootstrap');
      assert.equal(boot.length, 1, 'expected exactly one launchctl bootstrap');
      assert.equal(boot[0].args[1], 'gui/501');
      assert.match(boot[0].args[2] ?? '', new RegExp(`${RELAY_LABEL_RE}\\.plist$`));
      const wrapperPath = join(home, 'voice-inbox', 'run-relay-poller.sh');
      assert.ok(existsSync(wrapperPath), `wrapper missing at ${wrapperPath}`);
      const sh = readFileSync(wrapperPath, 'utf8');
      assert.ok(sh.includes('exec'), 'wrapper execs the poller');
      assert.ok(sh.includes(pollerJs), 'wrapper points at the poller script');
      assert.ok(sh.includes('VOICE_INBOX_RELAY_SECRET'), 'wrapper extracts the relay secret');
      assert.ok(sh.includes('sed -n'), 'wrapper reads secrets.env via the pinned sed line');
      assert.match(outLines.join('\n'), /bootstrap/);
    });
  });

  it('darwin: start relay refuses an unprovisioned home', async () => {
    const home = trackedHome(); // deliberately no voice-inbox/relay.json
    const calls: ExecCall[] = [];
    const { deps, errLines } = makeDeps(home, {
      platform: 'darwin',
      execFn: darwinExec(calls, ''),
    });
    const code = await svcCommand(['start', 'relay'], deps);
    assert.equal(code, 1);
    assert.match(errLines.join('\n'), /relay not provisioned: copy relay\.json from the provisioning bundle first/);
    assert.equal(calls.filter((c) => c.file === 'launchctl').length, 0,
      'never bootstrap an unprovisioned relay');
  });

  it('darwin: stop relay boots out the relay label', async () => {
    const home = trackedHome();
    const calls: ExecCall[] = [];
    const { deps, outLines } = makeDeps(home, {
      platform: 'darwin',
      execFn: darwinExec(calls, 'pid = 1234\nstate = running\n'),
    });
    const code = await svcCommand(['stop', 'relay'], deps);
    assert.equal(code, 0);
    const bootout = calls.find((c) => c.file === 'launchctl' && c.args[0] === 'bootout');
    assert.ok(bootout, 'expected a launchctl bootout call');
    assert.match(bootout.args[1] ?? '', new RegExp(`^gui/501/${RELAY_LABEL_RE}$`));
    assert.match(outLines.join('\n'), /plist kept/i);
  });

  it('darwin: status relay reads launchctl print', async () => {
    const home = trackedHome();
    const calls: ExecCall[] = [];
    const { deps, outLines } = makeDeps(home, {
      platform: 'darwin',
      isAliveFn: (pid) => pid === 1234,
      execFn: darwinExec(calls, 'pid = 1234\nstate = running\n'),
    });
    const code = await svcCommand(['status', 'relay'], deps);
    assert.equal(code, 0);
    assert.match(outLines.join('\n'), new RegExp(`relay\\s+running \\(pid 1234; launchd ${RELAY_LABEL_RE}\\)`));
    const print = calls.find((c) => c.file === 'launchctl' && c.args[0] === 'print');
    assert.ok(print, 'expected a launchctl print call');
    assert.match(print.args[1] ?? '', new RegExp(`^gui/501/${RELAY_LABEL_RE}$`));
  });

  it('darwin: status relay reports not installed when launchctl print fails', async () => {
    const home = trackedHome();
    const calls: ExecCall[] = [];
    const { deps, outLines } = makeDeps(home, {
      platform: 'darwin',
      isAliveFn: () => false,
      execFn: darwinExec(calls, null),
    });
    const code = await svcCommand(['status', 'relay'], deps);
    assert.equal(code, 0);
    assert.match(outLines.join('\n'), /relay\s+not installed/);
  });

  it('labels never collide: the vi label and the relay label differ for the same home', () => {
    const home = trackedHome();
    return withPaHome(home, () => {
      const vi = viLaunchdLabel();
      const relay = relayLaunchdLabel();
      assert.notEqual(vi, relay);
      // Both ride the same hash-suffix contract, so the collision-freedom
      // must come from the base names, not the suffix.
      assert.match(vi, new RegExp(`^${VI_LABEL_RE}$`));
      assert.match(relay, new RegExp(`^${RELAY_LABEL_RE}$`));
      return Promise.resolve();
    });
  });

  it('linux: start voice-inbox reports unsupported and never execs', async () => {
    const home = trackedHome();
    const calls: ExecCall[] = [];
    const { deps, errLines } = makeDeps(home, {
      platform: 'linux',
      execFn: (file, args) => { calls.push({ file, args }); return ''; },
    });
    const code = await svcCommand(['start', 'voice-inbox'], deps);
    assert.equal(code, 1);
    assert.match(errLines.join('\n'), /voice-inbox service ops are not supported on linux \(schtasks on win32; launchd on darwin for voice-inbox and relay\)/);
    assert.equal(calls.filter((c) => c.file === 'schtasks' || c.file === 'crontab').length, 0);
  });

  it('linux: status prints unsupported on this platform for non-catchup services', async () => {
    const home = trackedHome();
    const { deps, outLines } = makeDeps(home, {
      platform: 'linux',
      execFn: () => '',
    });
    const code = await svcCommand(['status', 'voice-inbox'], deps);
    assert.equal(code, 0);
    assert.match(outLines.join('\n'), /voice-inbox\s+unsupported on this platform/);
  });

  it('posix: catchup status reads the lock pid + crontab sentinel', async () => {
    const home = trackedHome();
    writeFileSync(join(home, 'catchup-loop.lock'), '5555\n');
    const sentinel = `# ${scheduledTaskName('PA-Catchup')} (managed by pa schedules sync)`;
    const calls: ExecCall[] = [];
    const { deps, outLines } = makeDeps(home, {
      platform: 'darwin',
      isAliveFn: (pid) => pid === 5555,
      execFn: (file, args) => {
        calls.push({ file, args });
        if (file === 'crontab' && args[0] === '-l') {
          return `* * * * * /bin/sh /home/u/.pa/run-catchup-watchdog.sh ${sentinel}\n`;
        }
        return '';
      },
    });
    const code = await svcCommand(['status', 'catchup'], deps);
    assert.equal(code, 0);
    assert.match(outLines.join('\n'), /catchup\s+running \(pid 5555; cron sentinel present\)/);
    assert.ok(calls.some((c) => c.file === 'crontab'), 'expected a crontab -l query');
    assert.equal(calls.filter((c) => c.file === 'schtasks').length, 0);
  });

  it('posix: catchup status with no lock and no sentinel reports not installed', async () => {
    const home = trackedHome();
    const { deps, outLines } = makeDeps(home, {
      platform: 'linux',
      isAliveFn: () => false,
      execFn: (file) => (file === 'crontab' ? '' : ''),
    });
    const code = await svcCommand(['status', 'catchup'], deps);
    assert.equal(code, 0);
    assert.match(outLines.join('\n'), /catchup\s+not installed/);
  });
});

// Part B — the cases needing the new seams (spawnFn detached start, killFn
// POSIX signals, userHomeDir/viServerJsPath hermetic file paths). PA_HOME is
// set to the temp home around each call: viLaunchdLabel/catchup paths resolve
// from the env var, not the injected paHomeDir.

describe('pa svc — POSIX arms (new seams)', () => {
  /** Runs fn with PA_HOME set to home, always restoring. */
  function withPaHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.PA_HOME;
    process.env.PA_HOME = home;
    return fn().finally(() => {
      if (prev === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prev;
    });
  }

  function viServerStub(home: string): string {
    const serverJs = join(home, 'vi-dist', 'server.js');
    mkdirSync(dirname(serverJs), { recursive: true });
    writeFileSync(serverJs, '// stub server\n');
    return serverJs;
  }

  it('darwin: start voice-inbox writes wrapper+plist then bootstraps', async () => {
    const home = trackedHome();
    const userHome = trackedHome();
    const serverJs = viServerStub(home);
    const calls: ExecCall[] = [];
    await withPaHome(home, async () => {
      const { deps, outLines } = makeDeps(home, {
        platform: 'darwin',
        userHomeDir: userHome,
        viServerJsPath: serverJs,
        execFn: darwinExec(calls, 'state = waiting\n'),
      });
      const code = await svcCommand(['start', 'voice-inbox'], deps);
      assert.equal(code, 0);
      assert.match(outLines.join('\n'), /bootstrap/);

      const label = viLaunchdLabel();
      const plistPath = viLaunchdPlistPath(label, userHome);
      const wrapperPath = viServerWrapperPath(home);
      assert.ok(existsSync(plistPath), `plist missing at ${plistPath}`);
      assert.ok(existsSync(wrapperPath), `wrapper missing at ${wrapperPath}`);

      const sh = readFileSync(wrapperPath, 'utf8');
      assert.match(sh, /^#!\/bin\/sh\n/);
      assert.ok(sh.includes(`PA_HOME='${home}'`), 'wrapper pins PA_HOME');
      assert.ok(sh.includes('[ -f "$PA_HOME/service-env.sh" ]'), 'wrapper sources the env seam');
      assert.ok(sh.trimEnd().split('\n').pop()!.startsWith('exec '), 'exec tail');

      const plist = readFileSync(plistPath, 'utf8');
      assert.ok(plist.includes(`<key>Label</key><string>${label}</string>`));
      assert.ok(plist.includes(`<string>${wrapperPath}</string>`));

      const boot = calls.find((c) => c.file === 'launchctl' && c.args[0] === 'bootstrap');
      assert.ok(boot, 'expected launchctl bootstrap');
      assert.deepEqual([...boot.args], ['bootstrap', 'gui/501', plistPath]);
    });
  });

  it('darwin: start falls back to kickstart when the label is already loaded', async () => {
    const home = trackedHome();
    const userHome = trackedHome();
    const serverJs = viServerStub(home);
    const calls: ExecCall[] = [];
    await withPaHome(home, async () => {
      let phase = 0;
      const execFn: SvcExecFn = (file, args) => {
        calls.push({ file, args });
        if (file === 'id') return '501\n';
        if (file === 'launchctl' && args[0] === 'bootstrap') { phase = 1; throw new Error('service already loaded'); }
        if (file === 'launchctl' && args[0] === 'print') {
          // the failure path re-prints to prove the label IS loaded
          return phase === 1 ? 'pid = 4242\nstate = running\n' : '';
        }
        return '';
      };
      const { deps, outLines } = makeDeps(home, {
        platform: 'darwin',
        userHomeDir: userHome,
        viServerJsPath: serverJs,
        execFn,
      });
      const code = await svcCommand(['start', 'voice-inbox'], deps);
      assert.equal(code, 0);
      const kick = calls.find((c) => c.file === 'launchctl' && c.args[0] === 'kickstart');
      assert.ok(kick, 'expected launchctl kickstart after bootstrap-failed-loaded');
      assert.match(kick.args[1] ?? '', new RegExp(`^gui/501/${VI_LABEL_RE}$`));
      assert.match(outLines.join('\n'), /kickstart/);
    });
  });

  it('darwin: restart with the label absent falls through to the start path', async () => {
    const home = trackedHome();
    const userHome = trackedHome();
    const serverJs = viServerStub(home);
    const calls: ExecCall[] = [];
    await withPaHome(home, async () => {
      const execFn: SvcExecFn = (file, args) => {
        calls.push({ file, args });
        if (file === 'id') return '501\n';
        if (file === 'launchctl' && args[0] === 'print') throw new Error('not loaded');
        return '';
      };
      const { deps, outLines } = makeDeps(home, {
        platform: 'darwin',
        userHomeDir: userHome,
        viServerJsPath: serverJs,
        execFn,
      });
      const code = await svcCommand(['restart', 'voice-inbox'], deps);
      assert.equal(code, 0);
      assert.equal(calls.filter((c) => c.file === 'launchctl' && c.args[0] === 'kickstart').length, 0,
        'absent label must not kickstart');
      assert.ok(calls.some((c) => c.file === 'launchctl' && c.args[0] === 'bootstrap'),
        'absent label ⇒ bootstrap via the start path');
      assert.ok(existsSync(viLaunchdPlistPath(viLaunchdLabel(), userHome)), 'start path wrote the plist');
      assert.match(outLines.join('\n'), /bootstrap/);
    });
  });

  it('darwin: restart on a loaded label kickstarts -k', async () => {
    const home = trackedHome();
    const userHome = trackedHome();
    const serverJs = viServerStub(home);
    const calls: ExecCall[] = [];
    await withPaHome(home, async () => {
      const { deps, outLines } = makeDeps(home, {
        platform: 'darwin',
        userHomeDir: userHome,
        viServerJsPath: serverJs,
        execFn: darwinExec(calls, 'pid = 99\nstate = running\n'),
      });
      const code = await svcCommand(['restart', 'voice-inbox'], deps);
      assert.equal(code, 0);
      const kick = calls.find((c) => c.file === 'launchctl' && c.args[0] === 'kickstart');
      assert.ok(kick, 'expected kickstart -k');
      assert.equal(kick.args[1], '-k');
      assert.match(kick.args[2] ?? '', new RegExp(`^gui/501/${VI_LABEL_RE}$`));
      assert.equal(calls.filter((c) => c.args[0] === 'bootstrap').length, 0);
      assert.match(outLines.join('\n'), /kickstart/);
    });
  });

  it('darwin: stop keeps the plist on disk (stop ≠ uninstall)', async () => {
    const home = trackedHome();
    const userHome = trackedHome();
    await withPaHome(home, async () => {
      const plistPath = viLaunchdPlistPath(viLaunchdLabel(), userHome);
      mkdirSync(dirname(plistPath), { recursive: true });
      writeFileSync(plistPath, '<plist/>');
      const calls: ExecCall[] = [];
      const { deps } = makeDeps(home, {
        platform: 'darwin',
        userHomeDir: userHome,
        execFn: darwinExec(calls, ''),
      });
      const code = await svcCommand(['stop', 'voice-inbox'], deps);
      assert.equal(code, 0);
      assert.ok(calls.some((c) => c.file === 'launchctl' && c.args[0] === 'bootout'));
      assert.ok(existsSync(plistPath), 'plist must survive stop — a later start re-bootstraps it');
    });
  });

  it('darwin: start voice-inbox fails when the dist build is missing', async () => {
    const home = trackedHome();
    const userHome = trackedHome();
    const missing = join(home, 'vi-dist', 'server.js'); // never written
    const calls: ExecCall[] = [];
    await withPaHome(home, async () => {
      const { deps, errLines } = makeDeps(home, {
        platform: 'darwin',
        userHomeDir: userHome,
        viServerJsPath: missing,
        execFn: darwinExec(calls, ''),
      });
      const code = await svcCommand(['start', 'voice-inbox'], deps);
      assert.equal(code, 1);
      assert.match(errLines.join('\n'), new RegExp(`voice-inbox dist not built at .*server\\.js`));
      assert.equal(calls.filter((c) => c.file === 'launchctl').length, 0,
        'never bootstrap a stale guess — fail before any launchctl');
    });
  });

  it('posix: catchup stop SIGTERMs the lock pid (killFn seam)', async () => {
    const home = trackedHome();
    writeFileSync(join(home, 'catchup-loop.lock'), '7777\n');
    await withPaHome(home, async () => {
      let alive = true;
      const kills: Array<{ pid: number; signal: string | number }> = [];
      const { deps, outLines } = makeDeps(home, {
        platform: 'darwin',
        isAliveFn: () => alive,
        killFn: (pid, signal) => { kills.push({ pid, signal }); alive = false; },
      });
      const code = await svcCommand(['stop', 'catchup'], deps);
      assert.equal(code, 0);
      assert.deepEqual(kills, [{ pid: 7777, signal: 'SIGTERM' }]);
      assert.match(outLines.join('\n'), /stopped/i);
    });
  });

  it('posix: catchup stop escalates to SIGKILL after the 3 s grace', async () => {
    const home = trackedHome();
    writeFileSync(join(home, 'catchup-loop.lock'), '8888\n');
    await withPaHome(home, async () => {
      let alive = true;
      const kills: Array<{ pid: number; signal: string | number }> = [];
      const { deps, outLines } = makeDeps(home, {
        platform: 'linux',
        isAliveFn: () => alive,
        killFn: (pid, signal) => {
          kills.push({ pid, signal });
          if (signal === 'SIGKILL') alive = false; // SIGTERM ignored — forces the grace window
        },
      });
      const code = await svcCommand(['stop', 'catchup'], deps);
      assert.equal(code, 0);
      assert.deepEqual(kills, [
        { pid: 8888, signal: 'SIGTERM' },
        { pid: 8888, signal: 'SIGKILL' },
      ]);
      assert.match(outLines.join('\n'), /SIGKILL|force/i);
    });
  });

  it('posix: catchup stop with no live loop is a no-op report', async () => {
    const home = trackedHome();
    await withPaHome(home, async () => {
      const { deps, outLines } = makeDeps(home, {
        platform: 'linux',
        isAliveFn: () => false,
        killFn: () => { throw new Error('must never kill'); },
      });
      const code = await svcCommand(['stop', 'catchup'], deps);
      assert.equal(code, 0);
      assert.match(outLines.join('\n'), /no live loop \(lock absent or holder dead\) — nothing to stop/);
    });
  });

  it('posix: catchup start spawns the watchdog detached via spawnFn', async () => {
    const home = trackedHome();
    const scriptPath = join(home, 'run-catchup-watchdog.sh');
    writeFileSync(scriptPath, '#!/bin/sh\n');
    await withPaHome(home, async () => {
      const spawns: Array<{ file: string; args: readonly string[]; opts: any }> = [];
      let unrefed = 0;
      const { deps, outLines } = makeDeps(home, {
        platform: 'linux',
        spawnFn: (file, args, opts) => { spawns.push({ file, args, opts }); return { unref: () => { unrefed++; } }; },
      });
      const code = await svcCommand(['start', 'catchup'], deps);
      assert.equal(code, 0);
      assert.equal(spawns.length, 1);
      assert.equal(spawns[0].file, 'sh');
      assert.deepEqual([...spawns[0].args], [scriptPath]);
      assert.equal(spawns[0].opts.detached, true);
      assert.equal(spawns[0].opts.stdio, 'ignore');
      assert.equal(unrefed, 1, 'the detached child must be unrefed so pa exits');
      assert.match(outLines.join('\n'), /watchdog spawned/);
    });
  });

  it('posix: catchup start without the watchdog script points at pa schedules sync', async () => {
    const home = trackedHome(); // no run-catchup-watchdog.sh written
    await withPaHome(home, async () => {
      const { deps, errLines } = makeDeps(home, { platform: 'linux' });
      const code = await svcCommand(['start', 'catchup'], deps);
      assert.equal(code, 1);
      assert.match(errLines.join('\n'), /pa schedules sync/);
    });
  });
  it('deep-recheck F-C: catchup start resolves the watchdog script under deps.paHomeDir, not env PA_HOME', async () => {
    const home = trackedHome();
    const envHome = trackedHome(); // a DIFFERENT home is what PA_HOME names
    const scriptPath = join(home, 'run-catchup-watchdog.sh');
    writeFileSync(scriptPath, '#!/bin/sh\n');
    // Deliberately no script under envHome — if the arm still read the
    // env-pinned catchupWatchdogScriptPath() it would report "missing".
    await withPaHome(envHome, async () => {
      const spawns: Array<{ file: string; args: readonly string[]; opts: any }> = [];
      const { deps } = makeDeps(home, {
        platform: 'linux',
        spawnFn: (file, args, opts) => { spawns.push({ file, args, opts }); return { unref: () => {} }; },
      });
      const code = await svcCommand(['start', 'catchup'], deps);
      assert.equal(code, 0, 'script under deps.paHomeDir must be found even when PA_HOME differs');
      assert.equal(spawns.length, 1);
      assert.deepEqual([...spawns[0].args], [scriptPath]);
    });
  });

  it('deep-recheck F-B: darwin start creates the plist logDir so launchd can write server logs', async () => {
    const home = trackedHome();
    const userHome = trackedHome();
    const serverJs = viServerStub(home);
    const calls: ExecCall[] = [];
    await withPaHome(home, async () => {
      const { deps, outLines } = makeDeps(home, {
        platform: 'darwin',
        userHomeDir: userHome,
        viServerJsPath: serverJs,
        execFn: darwinExec(calls, 'state = waiting\n'),
      });
      const code = await svcCommand(['start', 'voice-inbox'], deps);
      assert.equal(code, 0);
      const logDir = join(home, 'logs');
      assert.ok(existsSync(logDir), `logDir ${logDir} missing — launchd would drop server stdout/stderr`);
      const plist = readFileSync(viLaunchdPlistPath(viLaunchdLabel(), userHome), 'utf8');
      assert.ok(plist.includes(`${logDir}/voice-inbox-server.log`), 'plist must point at the created logDir');
      assert.match(outLines.join('\n'), /bootstrap/);
    });
  });
});

describe('deep-recheck F-H: darwin status never feeds pid 0 to isAliveFn', () => {
  /** Local twin of the POSIX-arms helper — runs fn with PA_HOME set, always restoring. */
  async function withPaHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.PA_HOME;
    process.env.PA_HOME = home;
    try { return await fn(); } finally {
      if (prev === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prev;
    }
  }

  it('launchctl print pid = 0 → stopped, not running (kill(0,0) probes the own process group)', async () => {
    const home = trackedHome();
    await withPaHome(home, async () => {
      const calls: ExecCall[] = [];
      const { deps, outLines } = makeDeps(home, {
        platform: 'darwin',
        execFn: darwinExec(calls, 'pid = 0\nstate = waiting\n'),
        // The DEFAULT (uninjected) isAliveFn on POSIX returns true for pid 0 —
        // inject the same shape here to prove the guard blocks the call.
        isAliveFn: (pid) => { if (pid === 0) return true; return false; },
      });
      const code = await svcCommand(['status', 'voice-inbox'], deps);
      assert.equal(code, 0);
      assert.match(outLines.join('\n'), /stopped|no pid|loaded/i);
      assert.doesNotMatch(outLines.join('\n'), /running \(pid 0/);
    });
  });
});
