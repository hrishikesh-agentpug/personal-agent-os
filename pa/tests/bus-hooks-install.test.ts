import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// SPEC P3: one generator, one installer, one status reader for the bus hook
// wiring. R2 method: the exports under test are reached through an any-typed
// namespace so the file compiles before they exist. Every case runs in a temp
// HOME, temp PA_HOME and a fixture repo checkout; nothing touches a live config.

const LAUNCHER = '#!/bin/sh\n# fixture pa-hook.sh\nexit 0\n';
const FIVE = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'FileChanged'];

const LEGACY_START =
  'PA_WORKER=claude PA_HOOK_EVENT=SessionStart python3 "/old/repo/pa/scripts/hooks/bus-session-start.py" || PA_WORKER=claude PA_HOOK_EVENT=SessionStart python "/old/repo/pa/scripts/hooks/bus-session-start.py"';
const LEGACY_INJECT =
  'PA_WORKER=claude PA_HOOK_EVENT=Stop python3 "/old/repo/pa/scripts/hooks/bus-inject-claude.py" || PA_WORKER=claude PA_HOOK_EVENT=Stop python "/old/repo/pa/scripts/hooks/bus-inject-claude.py"';

describe('bus hook installer (P3)', () => {
  let root: string;
  let home: string;
  let paHomeDir: string;
  let repo: string;
  const savedPaHome = process.env.PA_HOME;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bus-hooks-install-'));
    home = join(root, 'home');
    paHomeDir = join(root, 'pa-home');
    repo = join(root, 'repo');
    mkdirSync(join(home, '.claude', 'hooks'), { recursive: true });
    mkdirSync(paHomeDir, { recursive: true });
    mkdirSync(join(repo, 'pa', 'scripts', 'hooks'), { recursive: true });
    writeFileSync(join(repo, 'pa', 'scripts', 'hooks', 'pa-hook.sh'), LAUNCHER, 'utf8');
    process.env.PA_HOME = paHomeDir;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    if (savedPaHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = savedPaHome;
  });

  const load = async (): Promise<any> => import('../src/lib/provision.js');
  const opts = (extra: Record<string, unknown> = {}) => ({ repoRoot: repo, paHomeDir, homeDir: home, ...extra });
  const userSettings = () => join(home, '.claude', 'settings.json');
  const workerSettings = () => join(root, 'worker-cfg', 'settings.json');
  const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
  const backups = (dir: string) => readdirSync(dir).filter((f) => /^settings\.json\.bak-pa-bus-\d{14}/.test(f));

  it('writes the record, a byte-identical 0755 launcher and the ~/.pa-home pointer', async () => {
    const mod = await load();
    const r = await mod.ensureBusHookLauncher(opts());
    assert.equal(r.recordPath, join(paHomeDir, 'bus', 'hooks-dir'));
    assert.equal(r.launcherPath, join(home, '.claude', 'hooks', 'pa-hook.sh'));
    assert.equal(r.recordChanged, true);
    assert.equal(r.launcherChanged, true);
    assert.equal(readFileSync(r.recordPath, 'utf8'), `${join(repo, 'pa', 'scripts', 'hooks').replace(/\\/g, '/')}\n`);
    assert.equal(readFileSync(r.launcherPath, 'utf8'), LAUNCHER);
    if (process.platform !== 'win32') assert.equal(statSync(r.launcherPath).mode & 0o777, 0o755);
    assert.equal(readFileSync(join(home, '.pa-home'), 'utf8'), `${paHomeDir}\n`);
    const again = await mod.ensureBusHookLauncher(opts());
    assert.equal(again.recordChanged, false);
    assert.equal(again.launcherChanged, false);
  });

  it('dryRun reports changes and writes nothing', async () => {
    const mod = await load();
    const r = await mod.ensureBusHookLauncher(opts({ dryRun: true }));
    assert.equal(r.recordChanged, true);
    assert.equal(r.launcherChanged, true);
    assert.equal(existsSync(r.recordPath), false);
    assert.equal(existsSync(r.launcherPath), false);
    assert.equal(existsSync(join(home, '.pa-home')), false);
  });

  it('merges the five entries into a missing settings file, and a second run adds nothing', async () => {
    const mod = await load();
    const first = await mod.installBusHooks(opts({ settingsPaths: [userSettings()] }));
    assert.deepEqual(first.settings[0].added.sort(), FIVE.map((e) => `hooks.${e}`).sort());
    assert.equal(first.settings[0].removedLegacy, 0);
    assert.equal(first.settings[0].backup, undefined, 'a file created from {} has nothing to back up');
    const bytes = readFileSync(userSettings(), 'utf8');
    for (const e of FIVE) assert.equal(readJson(userSettings()).hooks[e].length, 1);

    const second = await mod.installBusHooks(opts({ settingsPaths: [userSettings()] }));
    assert.deepEqual(second.settings[0].added, []);
    assert.equal(second.launcherChanged, false);
    assert.equal(readFileSync(userSettings(), 'utf8'), bytes, 'idempotent: bytes unchanged');
    assert.equal(backups(join(home, '.claude')).length, 0, 'no change, no backup');
  });

  it('removes legacy entries, leaves unrelated hooks and keys equal, backs up, deletes the old script', async () => {
    const mod = await load();
    const unrelatedGroupA = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-post' }] };
    const mixedGroup = {
      hooks: [{ type: 'command', command: LEGACY_START }, { type: 'command', command: 'echo user-start', timeout: 3 }],
    };
    const before = {
      model: 'user-choice',
      mcpServers: { x: { command: 'keep' } },
      hooks: {
        SessionStart: [mixedGroup],
        Stop: [{ hooks: [{ type: 'command', command: LEGACY_INJECT }] }],
        PostToolUse: [unrelatedGroupA],
        Notification: [{ hooks: [{ type: 'command', command: 'echo notify' }] }],
      },
    };
    writeFileSync(userSettings(), JSON.stringify(before, null, 2), 'utf8');
    const oldScript = join(home, '.claude', 'hooks', 'bus-session-start.py');
    writeFileSync(oldScript, '# legacy', 'utf8');
    writeFileSync(join(home, '.claude', 'hooks', 'other.sh'), '# keep me', 'utf8');

    const r = await mod.installBusHooks(opts({ settingsPaths: [userSettings()] }));
    assert.equal(r.settings[0].removedLegacy, 2);
    assert.ok(r.settings[0].backup && existsSync(r.settings[0].backup), 'backup present');
    assert.match(r.settings[0].backup, /settings\.json\.bak-pa-bus-\d{14}/);
    assert.deepEqual(readJson(r.settings[0].backup), before, 'backup holds the pre-edit content');

    const after = readJson(userSettings());
    assert.equal(after.model, 'user-choice');
    assert.deepEqual(after.mcpServers, before.mcpServers);
    assert.deepEqual(after.hooks.Notification, before.hooks.Notification);
    assert.deepEqual(after.hooks.PostToolUse[0], unrelatedGroupA, 'unrelated group untouched and first');
    assert.deepEqual(after.hooks.SessionStart[0], { hooks: [{ type: 'command', command: 'echo user-start', timeout: 3 }] });
    assert.equal(after.hooks.SessionStart.length, 2, 'user group plus ours');
    assert.equal(after.hooks.Stop.length, 1, 'emptied legacy group removed, ours appended');
    const flat = JSON.stringify(after);
    assert.doesNotMatch(flat, /python3? "/, 'no legacy python command remains');
    assert.equal(existsSync(oldScript), false, 'old session-start script deleted');
    assert.equal(existsSync(join(home, '.claude', 'hooks', 'other.sh')), true, 'other files kept');
  });

  it('handles a worker settings path alongside the user path', async () => {
    const mod = await load();
    mkdirSync(join(root, 'worker-cfg'), { recursive: true });
    writeFileSync(workerSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: LEGACY_INJECT }] }] } }), 'utf8');
    const r = await mod.installBusHooks(opts({ settingsPaths: [userSettings(), workerSettings()] }));
    assert.equal(r.settings.length, 2);
    assert.equal(r.settings[1].path, workerSettings());
    assert.equal(r.settings[1].removedLegacy, 1);
    assert.equal(backups(join(root, 'worker-cfg')).length, 1);
    assert.equal(readJson(workerSettings()).hooks.Stop.length, 1);
    const st = await mod.busHooksStatus(opts({ settingsPaths: [userSettings(), workerSettings()] }));
    assert.equal(st.recordOk, true);
    assert.equal(st.launcherMatches, true);
    for (const s of st.settings) {
      assert.deepEqual([...s.present].sort(), [...FIVE].sort());
      assert.deepEqual(s.missing, []);
      assert.equal(s.legacy, 0);
    }
  });

  it('status reports missing parts, legacy entries and a project-level duplicate', async () => {
    const mod = await load();
    const empty = await mod.busHooksStatus(opts({ settingsPaths: [userSettings()] }));
    assert.equal(empty.recordOk, false);
    assert.equal(empty.launcherMatches, false);
    assert.deepEqual(empty.settings[0].present, []);
    assert.equal(empty.settings[0].missing.length, 5);

    writeFileSync(userSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: LEGACY_INJECT }] }] } }), 'utf8');
    const legacy = await mod.busHooksStatus(opts({ settingsPaths: [userSettings()] }));
    assert.equal(legacy.settings[0].legacy, 1);

    await mod.installBusHooks(opts({ settingsPaths: [userSettings()] }));
    const project = join(root, 'project-settings.json');
    writeFileSync(project, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: LEGACY_INJECT }] }] } }), 'utf8');
    const dup = await mod.busHooksStatus(opts({ settingsPaths: [userSettings()], projectSettingsPath: project }));
    assert.ok(dup.projectDuplicates.length > 0, 'project duplicate reported');
    const clean = await mod.busHooksStatus(opts({ settingsPaths: [userSettings()] }));
    assert.deepEqual(clean.projectDuplicates, []);

    writeFileSync(join(home, '.claude', 'hooks', 'pa-hook.sh'), '# drifted', 'utf8');
    const drift = await mod.busHooksStatus(opts({ settingsPaths: [userSettings()] }));
    assert.equal(drift.launcherMatches, false);
  });
});
