import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// AI-264 WP-4: the ladder's claude hook-coexistence arm. E2E over a scratch
// HOME: a pre-populated ~/.claude/settings.json that ALREADY carries a user
// hook; the ladder runs via injected IO and the REAL coexistence engine; the
// artifact is the settings file's bytes.
import {
  defaultConfigureCli,
  hookEntriesForCli,
  runProvisionLadder,
  assertNoOperatorPaths,
  ESCAPE_HATCH_PROMPT,
  type ProvisionIo,
} from '../src/lib/provision.js';
import { applyAdditive, list, restore } from '../src/lib/coexistence.js';

const LAUNCHER_BYTES = '#!/bin/sh\n# fixture pa-hook.sh\nexit 0\n';

/** Temp repo checkout carrying the launcher source the installer copies. */
function fixtureRepo(parent: string): string {
  const repo = join(parent, 'repo');
  mkdirSync(join(repo, 'pa', 'scripts', 'hooks'), { recursive: true });
  writeFileSync(join(repo, 'pa', 'scripts', 'hooks', 'pa-hook.sh'), LAUNCHER_BYTES, 'utf8');
  return repo;
}

/** SPEC 3.9, byte for byte as parsed JSON. */
const SPEC_39 = {
  SessionStart: [{ hooks: [{ type: 'command', command: 'sh "$HOME/.claude/hooks/pa-hook.sh" bus-session-start.py SessionStart', timeout: 10 }] }],
  UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'sh "$HOME/.claude/hooks/pa-hook.sh" bus-inject-claude.py UserPromptSubmit', timeout: 10 }] }],
  PostToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash', hooks: [{ type: 'command', command: 'sh "$HOME/.claude/hooks/pa-hook.sh" bus-inject-claude.py PostToolUse', timeout: 10 }] }],
  Stop: [{ hooks: [{ type: 'command', command: 'sh "$HOME/.claude/hooks/pa-hook.sh" bus-inject-claude.py Stop', timeout: 20 }] }],
  FileChanged: [{ hooks: [{ type: 'command', command: 'sh "$HOME/.claude/hooks/pa-hook.sh" bus-watch-claude.py FileChanged', asyncRewake: true, timeout: 30 }] }],
};

const HOOK_ASK =
  'may the assistant also notice when you are using claude, so they can work together? (yes/no)';

const USER_SETTINGS =
  '{\n  "model": "user-choice",\n  "hooks": {\n    "SessionStart": [\n      {\n        "hooks": [{ "type": "command", "command": "echo user-start" }]\n      }\n    ]\n  }\n}\n';

describe('provision ladder — claude hook coexistence arm', () => {
  let scratch: string;
  const saved = {
    PA_HOME: process.env.PA_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };

  afterEach(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    scratch = undefined as unknown as string;
  });

  function fixture(): { settings: string; paHome: string } {
    scratch = mkdtempSync(join(tmpdir(), 'provision-hooks-'));
    process.env.HOME = scratch;
    process.env.USERPROFILE = scratch;
    const paHomeDir = join(scratch, 'pa-home');
    mkdirSync(paHomeDir, { recursive: true });
    process.env.PA_HOME = paHomeDir;
    mkdirSync(join(scratch, '.claude'), { recursive: true });
    const settings = join(scratch, '.claude', 'settings.json');
    writeFileSync(settings, USER_SETTINGS, 'utf8');
    return { settings, paHome: paHomeDir };
  }

  function makeIo(script: string[]): ProvisionIo & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      print: () => {},
      ask: async (q) => {
        asked.push(q);
        if (q !== HOOK_ASK && !q.includes('keep a copy of your assistant')) {
          assert.ok(q.includes(ESCAPE_HATCH_PROMPT), `connection ask carries the escape hatch: ${q}`);
        }
        const a = script.shift();
        assert.notEqual(a, undefined, `io script exhausted at: ${q}`);
        return a as string;
      },
    };
  }

  const realConfigure = (cli: Parameters<typeof defaultConfigureCli>[0], reason: Parameters<typeof defaultConfigureCli>[1]) =>
    defaultConfigureCli(cli, reason, { probeWingman: async () => false, apply: applyAdditive });

  it('hookEntriesForCli: claude yields exactly the five SPEC 3.9 entries; other CLIs yield none', () => {
    const entries = hookEntriesForCli('claude', '/opt/pa-fixture');
    assert.deepEqual(entries.map((e) => e.key), [
      'hooks.SessionStart', 'hooks.UserPromptSubmit', 'hooks.PostToolUse', 'hooks.Stop', 'hooks.FileChanged',
    ]);
    const built: Record<string, unknown> = {};
    for (const e of entries) built[e.key.split('.')[1]] = e.value;
    assert.deepEqual(built, SPEC_39);
    for (const e of entries) {
      const cmd = (e.value as Array<{ hooks: Array<{ command: string }> }>)[0].hooks[0].command;
      assertNoOperatorPaths(cmd);
      assert.doesNotMatch(cmd, /(^|[\s'"|;(])python(\s|$)/, `no bare python: ${cmd}`);
    }
    for (const other of ['codex', 'opencode', 'devin'] as const) {
      assert.deepEqual(hookEntriesForCli(other, '/opt/pa-fixture'), []);
    }
  });

  it('busHookCommand renders the launcher invocation', async () => {
    const mod: any = await import('../src/lib/provision.js');
    assert.equal(mod.BUS_HOOK_LAUNCHER, '$HOME/.claude/hooks/pa-hook.sh');
    assert.equal(mod.busHookCommand('bus-inject-claude.py', 'Stop'), 'sh "$HOME/.claude/hooks/pa-hook.sh" bus-inject-claude.py Stop');
  });

  it('E2E: YES appends 5 entries beside the user hook (user bytes intact), installs the launcher; restore removes exactly those', async () => {
    const { settings, paHome } = fixture();
    const io = makeIo(['yes', 'yes', 'no']); // connect claude; hooks yes; preserve no
    const r = await runProvisionLadder({
      io,
      discovery: { clis: [{ name: 'claude', onPath: true }], keys: [] },
      paHomeDir: paHome,
      configure: realConfigure,
      repoRoot: fixtureRepo(scratch),
    });
    assert.deepEqual(r.provisioned, ['claude']);
    assert.ok(io.asked.includes(HOOK_ASK), 'hook ask fired');
    assert.ok(
      io.asked.indexOf(HOOK_ASK) > io.asked.findIndex((q) => q.includes('may the assistant connect')),
      'hook ask comes AFTER the MCP connect ask/registration',
    );

    const cfg = JSON.parse(readFileSync(settings, 'utf8'));
    assert.equal(cfg.model, 'user-choice');
    assert.ok(cfg.mcpServers['pa-mcp'], 'MCP registered');
    assert.equal(cfg.hooks.SessionStart.length, 2, 'appended beside the user hook');
    assert.equal(cfg.hooks.SessionStart[0].hooks[0].command, 'echo user-start', 'user hook untouched and first');
    assert.equal(cfg.hooks.PostToolUse.length, 1);
    assert.equal(cfg.hooks.Stop.length, 1);
    assert.equal(cfg.hooks.UserPromptSubmit.length, 1);
    assert.equal(cfg.hooks.FileChanged.length, 1);
    assert.deepEqual(cfg.hooks.SessionStart[1], SPEC_39.SessionStart[0]);
    assert.deepEqual(cfg.hooks.FileChanged[0], SPEC_39.FileChanged[0]);
    // The launcher and its record were installed by the same arm.
    assert.equal(readFileSync(join(scratch, '.claude', 'hooks', 'pa-hook.sh'), 'utf8'), LAUNCHER_BYTES);
    assert.equal(readFileSync(join(paHome, 'bus', 'hooks-dir'), 'utf8'), `${join(scratch, 'repo', 'pa', 'scripts', 'hooks').replace(/\\/g, '/')}\n`);

    // Undo: the hooks row restores to the pre-hook bytes (MCP still in place).
    const rows = await list();
    const hookRow = rows.find((x) => x.addedKeys.includes('hooks.Stop'));
    assert.ok(hookRow, 'a registry row carries the hook keys');
    assert.deepEqual(hookRow!.priorArrayLength, { 'hooks.SessionStart': 1, 'hooks.UserPromptSubmit': 0, 'hooks.PostToolUse': 0, 'hooks.Stop': 0, 'hooks.FileChanged': 0 });
    const res = await restore(hookRow!.id);
    assert.equal(res.byteIdentical, true);
    const after = JSON.parse(readFileSync(settings, 'utf8'));
    assert.equal(after.hooks.SessionStart.length, 1);
    assert.equal(after.hooks.SessionStart[0].hooks[0].command, 'echo user-start');
    assert.equal(after.hooks.PostToolUse, undefined);
    assert.equal(after.hooks.Stop, undefined);
    assert.equal(after.hooks.UserPromptSubmit, undefined);
    assert.equal(after.hooks.FileChanged, undefined);
    assert.ok(after.mcpServers['pa-mcp'], 'only the 5 hook entries were removed');
  });

  it('CAN-FAIL: with the hook-append call stubbed out, the "user hook untouched + 5 entries present" check goes red', async () => {
    const { settings, paHome } = fixture();
    const io = makeIo(['yes', 'yes', 'no']);
    await runProvisionLadder({
      io,
      discovery: { clis: [{ name: 'claude', onPath: true }], keys: [] },
      paHomeDir: paHome,
      configure: realConfigure,
      repoRoot: fixtureRepo(scratch),
      applyHooks: async () => ({ added: [], collided: [] }), // the mutation: append never happens
    });
    const cfg = JSON.parse(readFileSync(settings, 'utf8'));
    const check = () => {
      assert.equal(cfg.hooks.SessionStart.length, 2);
      assert.equal(cfg.hooks.PostToolUse.length, 1);
      assert.equal(cfg.hooks.Stop.length, 1);
      assert.equal(cfg.hooks.FileChanged.length, 1);
    };
    assert.throws(check, 'the E2E assertion detects a missing append');
  });

  it('NO appends nothing and prints one skipped line', async () => {
    const { settings, paHome } = fixture();
    const lines: string[] = [];
    const io = makeIo(['yes', 'no', 'no']);
    const base = io.print;
    void base;
    const r = await runProvisionLadder({
      io: { ...io, print: (l) => lines.push(l) },
      discovery: { clis: [{ name: 'claude', onPath: true }], keys: [] },
      paHomeDir: paHome,
      configure: realConfigure,
      repoRoot: fixtureRepo(scratch),
    });
    assert.deepEqual(r.provisioned, ['claude']);
    const cfg = JSON.parse(readFileSync(settings, 'utf8'));
    assert.equal(cfg.hooks.SessionStart.length, 1, 'no hook appended');
    assert.equal(cfg.hooks.PostToolUse, undefined);
    assert.equal(cfg.hooks.Stop, undefined);
    assert.equal(lines.filter((l) => l.startsWith('[i] skipped') && l.includes('claude')).length, 1);
  });

  it('the NO line promises no re-run path: a re-run with pa already registered never offers hooks (deep-recheck 2026-10-30)', async () => {
    const { paHome } = fixture();
    const lines: string[] = [];
    const io1 = makeIo(['yes', 'no', 'no']); // connect; hooks NO; preserve no
    await runProvisionLadder({
      io: { ...io1, print: (l) => lines.push(l) },
      discovery: { clis: [{ name: 'claude', onPath: true }], keys: [] },
      paHomeDir: paHome,
      configure: realConfigure,
      repoRoot: fixtureRepo(scratch),
    });
    // The re-run the old line told the user to do: the MCP key now exists, so
    // registration collides and the ladder routes to the keep-settings ask —
    // offerHooks only runs after a SUCCESSFUL registration.
    // Answer by question (the re-run's ask sequence is the thing under test):
    // the hook ask (if ever reached) yes, connect-claude yes, keep-existing yes,
    // everything else (keep-a-copy, any free-tier offer) no.
    const io2 = { asked: [] as string[], print: () => {}, ask: async (q: string) => {
      io2.asked.push(q);
      if (q === HOOK_ASK || q.includes('keep your existing settings')) return 'yes';
      if (q.includes('claude') && q.includes('connect')) return 'yes';
      return 'no';
    } };
    await runProvisionLadder({
      io: io2,
      discovery: { clis: [{ name: 'claude', onPath: true }], keys: [] },
      paHomeDir: paHome,
      configure: realConfigure,
      repoRoot: fixtureRepo(scratch),
    });
    assert.equal(io2.asked.includes(HOOK_ASK), false, 'the re-run never reaches the hook ask');
    const skipped = lines.find((l) => l.startsWith('[i] skipped') && l.includes('claude'));
    assert.ok(skipped, 'one skipped line on NO');
    assert.doesNotMatch(skipped!, /again to add/, `the skipped line must not promise a path that does not exist: ${skipped}`);
  });

  it('a hook-key collision (map-shaped Stop) routes to the existing ask flow and writes nothing', async () => {
    const { settings, paHome } = fixture();
    writeFileSync(settings, '{"hooks":{"Stop":{"user":"map"}}}\n', 'utf8');
    const io = makeIo(['yes', 'yes', 'yes', 'no']); // connect; hooks yes; keep-settings yes; preserve no
    const r = await runProvisionLadder({
      io,
      discovery: { clis: [{ name: 'claude', onPath: true }], keys: [] },
      paHomeDir: paHome,
      configure: realConfigure,
      repoRoot: fixtureRepo(scratch),
    });
    assert.ok(r.collisions.some((c) => c.cli === 'claude' && c.keys.includes('hooks.Stop')));
    const cfg = JSON.parse(readFileSync(settings, 'utf8'));
    assert.deepEqual(cfg.hooks.Stop, { user: 'map' }, 'never overwritten');
    assert.equal(cfg.hooks.SessionStart, undefined, 'all-or-nothing: no partial hook write');
  });

  it('no hook ask for a CLI without a documented hook surface (codex)', async () => {
    const { paHome } = fixture();
    const io = makeIo(['yes', 'no']);
    await runProvisionLadder({
      io,
      discovery: { clis: [{ name: 'codex', onPath: true }], keys: [] },
      paHomeDir: paHome,
      configure: async () => ({ ok: true, detail: 'ok' }),
      repoRoot: fixtureRepo(scratch),
    });
    assert.ok(!io.asked.includes(HOOK_ASK));
  });
});
