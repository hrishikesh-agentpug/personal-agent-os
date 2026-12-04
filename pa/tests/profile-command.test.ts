// Profiles wave Phase 2, WP-02 (T2) — commands/profile.ts `pa profile` verbs,
// all temp homes (PA_HOME + mocked homedir; never the real ~/.pa or the real
// user-home index). initFn is a stub writing the DEFAULT_CONFIG-shaped tail
// (voice_inbox: + channels:) — no real `pa init` runs.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
// @ts-ignore — red-first accommodation (WP-02 G1): modules do not exist until
// this WP implements them; TS2307 suppression lets the file emit so the red
// run fails at runtime (MODULE_NOT_FOUND), not at compile time.
import { profileCommand } from '../src/commands/profile.js';
// @ts-ignore — same red-first accommodation.
import { readMachineIndex, writeMachineIndex, machineIndexPath } from '../src/lib/profiles.js';

const MINIMAL_CONFIG = `channels:
  default_mint_channel: pwa
  telegram:
    enabled: false
    control: false
  pwa:
    enabled: true
    default_conversation: "0_0"
voice_inbox:
  inbox_topic: "0_0"
`;

let dir = '';
let userHome = '';
let home = '';
const prevPaHome = process.env.PA_HOME;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pa-profile-cmd-'));
  userHome = join(dir, 'user');
  home = join(dir, 'home');
  mkdirSync(userHome, { recursive: true });
  mkdirSync(home, { recursive: true });
  process.env.PA_HOME = home;
  mock.method(os, 'homedir', () => userHome);
});

afterEach(() => {
  mock.restoreAll();
  if (prevPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = prevPaHome;
  rmSync(dir, { recursive: true, force: true });
});

/** initFn stub: writes the DEFAULT_CONFIG-shaped tail into whichever PA_HOME
 *  the command switched to (create switches before calling). */
function makeDeps(captured: { out: string[]; err: string[] }, extra: Record<string, unknown> = {}) {
  return {
    initFn: async () => {
      const h = process.env.PA_HOME!;
      mkdirSync(h, { recursive: true });
      writeFileSync(join(h, 'config.yaml'), MINIMAL_CONFIG, 'utf8');
    },
    out: (l: string) => captured.out.push(l),
    err: (l: string) => captured.err.push(l),
    now: () => Date.parse('2026-11-13T00:00:00.000Z'),
    ...extra,
  };
}

describe('pa profile create', () => {
  it('writes the index entry, splices port: under voice_inbox:, appends profile: + cli_env, prints the port', async () => {
    const workHome = join(dir, 'work-home');
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(
      ['create', 'work', '--home', workHome, '--machine', 'testbox'],
      makeDeps(cap),
    );
    assert.equal(code, 0, `create failed: ${cap.err.join(' | ')}`);

    const idx = readMachineIndex(machineIndexPath(userHome));
    const entry = idx.profiles['work'];
    assert.ok(entry, 'no work entry in the machine index');
    assert.equal(entry.paHome, resolve(workHome));
    assert.equal(entry.machine, 'testbox');
    assert.equal(entry.createdAt, '2026-11-13T00:00:00.000Z');
    assert.ok(Number.isInteger(entry.viPort) && entry.viPort! >= 8900 && entry.viPort! <= 8996, `viPort ${entry.viPort}`);

    const config = readFileSync(join(workHome, 'config.yaml'), 'utf8');
    const parsed = parseYaml(config) as { voice_inbox: { port: number }; profile: Record<string, unknown> };
    assert.equal(parsed.voice_inbox.port, entry.viPort);
    assert.equal(parsed.profile.name, 'work');
    assert.equal(parsed.profile.machine, 'testbox');
    assert.deepStrictEqual(
      parsed.profile.cli_env,
      { CLAUDE_CONFIG_DIR: join(workHome, 'cli-config', 'claude') },
    );

    // The empty dir IS the isolation wall (contract 4).
    assert.ok(existsSync(join(workHome, 'cli-config', 'claude')), 'cli-config/claude dir missing');

    // out names the port.
    assert.ok(
      cap.out.some((l) => l.includes(String(entry.viPort))),
      `out never named the port: ${cap.out.join(' | ')}`,
    );
    // Next-steps hint.
    assert.ok(
      cap.out.some((l) => l.includes('schedules sync')),
      `missing next-steps hint: ${cap.out.join(' | ')}`,
    );
  });

  it('CAN-FAIL: create against an already-indexed name → exit 1, target config untouched', async () => {
    const workHome = join(dir, 'work-home');
    const cap1 = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['create', 'work', '--home', workHome], makeDeps(cap1)), 0);

    const secondHome = join(dir, 'second-home');
    const cap2 = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['create', 'work', '--home', secondHome], makeDeps(cap2));
    assert.equal(code, 1, `expected exit 1, got ${code}`);
    // initFn was never reached — no config exists at the second home.
    assert.equal(existsSync(join(secondHome, 'config.yaml')), false, 'second home got a config anyway');
  });

  it('create against a paHome already indexed under a different name → exit 1', async () => {
    const workHome = join(dir, 'work-home');
    const cap1 = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['create', 'work', '--home', workHome], makeDeps(cap1)), 0);
    const cap2 = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['create', 'work2', '--home', workHome], makeDeps(cap2));
    assert.equal(code, 1, `expected exit 1, got ${code}`);
    assert.ok(cap2.err.some((l) => l.includes('work')), `err should name the clashing profile: ${cap2.err.join(' | ')}`);
  });

  it('bad name → exit 2 usage', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['create', 'Bad Name', '--home', join(dir, 'x')], makeDeps(cap));
    assert.equal(code, 2);
  });

  it('relative --home → exit 2', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['create', 'work', '--home', 'rel/home'], makeDeps(cap));
    assert.equal(code, 2);
  });

  it('initFn throws → err(message) + exit 1, PA_HOME restored', async () => {
    const workHome = join(dir, 'init-throw-home');
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(
      ['create', 'work', '--home', workHome],
      makeDeps(cap, {
        initFn: async () => {
          throw new Error('scaffold boom');
        },
      }),
    );
    assert.equal(code, 1, `expected exit 1, got ${code}`);
    assert.ok(
      cap.err.some((l) => l.includes('scaffold boom')),
      `err should carry the thrown message: ${cap.err.join(' | ')}`,
    );
    assert.equal(process.env.PA_HOME, home, 'PA_HOME not restored after initFn throw');
  });
});

describe('pa profile adopt', () => {
  it('config-less home → exit 1', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['adopt', 'personal', '--home', home], makeDeps(cap));
    assert.equal(code, 1);
  });

  it('first adopt records the file OWN port (seeded 9123), never a re-derived one', async () => {
    writeFileSync(
      join(home, 'config.yaml'),
      'voice_inbox:\n  port: 9123\n  inbox_topic: "0_0"\n',
      'utf8',
    );
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['adopt', 'personal', '--home', home], makeDeps(cap));
    assert.equal(code, 0, `adopt failed: ${cap.err.join(' | ')}`);
    const idx = readMachineIndex(machineIndexPath(userHome));
    assert.equal(idx.profiles['personal']?.viPort, 9123);
    assert.equal(idx.profiles['personal']?.paHome, resolve(home));
    // The block carries NO cli_env (contract 4 — zero behavior change).
    const parsed = parseYaml(readFileSync(join(home, 'config.yaml'), 'utf8')) as { profile: Record<string, unknown> };
    assert.equal(parsed.profile.name, 'personal');
    assert.equal(parsed.profile.cli_env, undefined, 'adopt must not seed cli_env');
  });

  it('adopt without --home uses PA_HOME', async () => {
    writeFileSync(
      join(home, 'config.yaml'),
      'voice_inbox:\n  inbox_topic: "0_0"\n',
      'utf8',
    );
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['adopt', 'personal'], makeDeps(cap));
    assert.equal(code, 0, `adopt failed: ${cap.err.join(' | ')}`);
    const idx = readMachineIndex(machineIndexPath(userHome));
    assert.equal(idx.profiles['personal']?.paHome, resolve(home));
    // No port in the file → viPort null, NOT a re-derived one.
    assert.equal(idx.profiles['personal']?.viPort, null);
  });

  it('CAN-FAIL: adopt on an adopted-once home → exit 1 naming the existing name', async () => {
    writeFileSync(
      join(home, 'config.yaml'),
      'voice_inbox:\n  inbox_topic: "0_0"\n',
      'utf8',
    );
    const cap1 = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['adopt', 'personal', '--home', home], makeDeps(cap1)), 0);
    const cap2 = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['adopt', 'othername', '--home', home], makeDeps(cap2));
    assert.equal(code, 1, `expected exit 1, got ${code}`);
    assert.ok(
      cap2.err.some((l) => l.includes('personal')),
      `err should name the existing profile: ${cap2.err.join(' | ')}`,
    );
  });
});

describe('pa profile list', () => {
  it('marks the current home; unindexed current → [current, unindexed]', async () => {
    // Seed a create for 'work' so the index has one row.
    const workHome = join(dir, 'work-home');
    const cap1 = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['create', 'work', '--home', workHome], makeDeps(cap1)), 0);

    // Current home carries an unindexed profile block.
    writeFileSync(
      join(home, 'config.yaml'),
      'voice_inbox:\n  inbox_topic: "0_0"\nprofile:\n  name: "personal"\n',
      'utf8',
    );
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['list'], makeDeps(cap));
    assert.equal(code, 0);
    const text = cap.out.join('\n');
    assert.ok(text.includes('work'), `list missed the index row: ${text}`);
    assert.ok(text.includes('[current, unindexed]'), `missing unindexed marker: ${text}`);
    assert.ok(text.includes('personal'), `missing current home profile name: ${text}`);
  });

  it('indexed current home → [current]', async () => {
    const cap1 = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['create', 'work', '--home', home], makeDeps(cap1)), 0);
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['list'], makeDeps(cap));
    assert.equal(code, 0);
    assert.ok(
      cap.out.some((l) => l.includes('work') && l.includes('[current]')),
      `missing current marker: ${cap.out.join(' | ')}`,
    );
    assert.ok(
      !cap.out.some((l) => l.includes('unindexed')),
      `created profile must not read unindexed: ${cap.out.join(' | ')}`,
    );
  });

  it('empty index + no block → the empty message', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['list'], makeDeps(cap));
    assert.equal(code, 0);
    assert.ok(
      cap.out.some((l) => l.includes('No profiles registered')),
      `missing empty message: ${cap.out.join(' | ')}`,
    );
  });
});

describe('pa profile sync-allowlist', () => {
  it('--to <name> resolves the index entry → stub receives toHome', async () => {
    const workHome = join(dir, 'work-home');
    writeMachineIndex(
      {
        version: 1,
        profiles: { work: { paHome: workHome, viPort: 8901, machine: 'm', createdAt: 't' } },
      },
      machineIndexPath(userHome),
    );
    const seen: Array<{ toHome: string; fromHome?: string; fromFile?: string }> = [];
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(
      ['sync-allowlist', '--to', 'work'],
      makeDeps(cap, {
        syncAllowlistFn: async (opts: { toHome: string; fromHome?: string; fromFile?: string }) => {
          seen.push(opts);
          return { written: join(opts.toHome, 'shared-allowlist.json'), rules: 2, identity: 1 };
        },
      }),
    );
    assert.equal(code, 0, `sync-allowlist failed: ${cap.err.join(' | ')}`);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].toHome, workHome);
    assert.equal(seen[0].fromHome, home, 'from should default to paHome()');
  });

  it('--to <abs-path> treats it as a path when no index name matches', async () => {
    const target = join(dir, 'bare-home');
    const seen: Array<{ toHome: string }> = [];
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(
      ['sync-allowlist', '--to', target],
      makeDeps(cap, {
        syncAllowlistFn: async (opts: { toHome: string }) => {
          seen.push(opts);
          return { written: '', rules: 0, identity: 0 };
        },
      }),
    );
    assert.equal(code, 0);
    assert.equal(seen[0]?.toHome, resolve(target));
  });

  it('module present + missing source yaml → clean "sync-allowlist failed:" err + exit 1, never an uncaught throw (deep-recheck F-E)', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    // No stub → the REAL ../lib/shared-allowlist.js loads (WP-04 landed) and
    // its strict source read throws — the verb must catch and report.
    const code = await profileCommand(['sync-allowlist', '--to', join(dir, 'sink-home')], makeDeps(cap));
    assert.equal(code, 1);
    assert.ok(
      cap.err.some((l) => l.startsWith('sync-allowlist failed:') && l.includes('no shared-allowlist.yaml')),
      `missing clean error line: ${cap.err.join(' | ')}`,
    );
  });

  it('stub that throws → clean "sync-allowlist failed:" err + exit 1 (never uncaught)', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(
      ['sync-allowlist', '--to', 'work'],
      makeDeps(cap, {
        syncAllowlistFn: async () => { throw new Error('cannot sync a home onto itself'); },
      }),
    );
    assert.equal(code, 1);
    assert.ok(
      cap.err.some((l) => l.startsWith('sync-allowlist failed:') && l.includes('cannot sync a home onto itself')),
      `missing clean error line: ${cap.err.join(' | ')}`,
    );
  });

  it('no --to → usage + exit 2 (argv check precedes the lazy import)', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['sync-allowlist'], makeDeps(cap));
    assert.equal(code, 2, `expected exit 2, got ${code} (err: ${cap.err.join(' | ')})`);
    assert.ok(
      cap.err.some((l) => l.includes('Usage: pa profile')),
      `missing usage text: ${cap.err.join(' | ')}`,
    );
  });
});

describe('pa profile export-allowlist', () => {
  it('no --out → usage + exit 2 (argv check precedes the lazy import)', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['export-allowlist'], makeDeps(cap));
    assert.equal(code, 2, `expected exit 2, got ${code} (err: ${cap.err.join(' | ')})`);
    assert.ok(
      cap.err.some((l) => l.includes('Usage: pa profile')),
      `missing usage text: ${cap.err.join(' | ')}`,
    );
  });

  it('export with missing source yaml → clean "export-allowlist failed:" err + exit 1 (deep-recheck F-E)', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['export-allowlist', '--out', join(dir, 'snap.json')], makeDeps(cap));
    assert.equal(code, 1);
    assert.ok(
      cap.err.some((l) => l.startsWith('export-allowlist failed:') && l.includes('no shared-allowlist.yaml')),
      `missing clean error line: ${cap.err.join(' | ')}`,
    );
  });
});

describe('usage', () => {
  it('no verb → exit 2', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand([], makeDeps(cap)), 2);
    assert.ok(cap.err.length > 0, 'usage went to out instead of err');
  });

  it('unknown verb → exit 2', async () => {
    const cap = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['frobnicate'], makeDeps(cap)), 2);
  });
});

describe('deep-recheck F-A: aliased-home guards (win32/darwin only)', () => {
  it('create on a CASE-VARIANT spelling of an indexed home refuses BEFORE touching its config', { skip: process.platform !== 'win32' && process.platform !== 'darwin' }, async () => {
    const workHome = join(dir, 'WorkHome');
    const cap1 = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['create', 'work', '--home', workHome], makeDeps(cap1)), 0);
    const before = readFileSync(join(workHome, 'config.yaml'), 'utf8');

    // Same dir, differently-cased basename — resolves to the same dir on
    // win32/darwin; the pre-fix guard compared resolve() strings and missed it.
    const variant = join(dir, 'WORKHOME');
    const cap2 = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['create', 'work2', '--home', variant], makeDeps(cap2));
    assert.equal(code, 1, `expected refusal, got ${code}`);
    assert.ok(cap2.err.some((l) => l.includes('work')), `err should name the clashing profile: ${cap2.err.join(' | ')}`);
    // The wall property: the victim home's config is byte-untouched — the
    // pre-fix code had already spliced a derived port into it.
    assert.equal(readFileSync(join(workHome, 'config.yaml'), 'utf8'), before, 'victim config mutated');
  });

  it('adopt refuses when the home is already indexed under a different name (index-vs-home collision)', async () => {
    const otherHome = join(dir, 'other-home');
    mkdirSync(otherHome, { recursive: true });
    writeFileSync(join(otherHome, 'config.yaml'), MINIMAL_CONFIG, 'utf8');
    // Index registers otherHome under 'personal' — its config lacks a
    // profile: block (the adopt-blocking file check does NOT fire here).
    const idx = readMachineIndex();
    idx.profiles['personal'] = { paHome: otherHome, viPort: 8787, machine: 'm', createdAt: 'x' };
    writeMachineIndex(idx);
    const cap = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['adopt', 'work', '--home', otherHome], makeDeps(cap));
    assert.equal(code, 1, `expected refusal, got ${code}`);
    assert.ok(cap.err.some((l) => l.includes('personal')), `err should name the registered profile: ${cap.err.join(' | ')}`);
  });
});

describe('deep-recheck F-G: home containment refusals', () => {
  it('create refuses a home nested INSIDE a registered profile home (wall breach)', async () => {
    const personalHome = join(dir, 'personal-home');
    const cap1 = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['create', 'personal', '--home', personalHome], makeDeps(cap1)), 0);

    const nested = join(personalHome, 'work-home');
    const cap2 = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['create', 'work', '--home', nested], makeDeps(cap2));
    assert.equal(code, 1, `expected refusal, got ${code}`);
    assert.ok(cap2.err.some((l) => l.includes('overlaps') && l.includes('personal')),
      `err should name the overlap: ${cap2.err.join(' | ')}`);
    assert.equal(existsSync(join(nested, 'config.yaml')), false, 'nested home got a config anyway');
  });

  it('create refuses a home that CONTAINS a registered profile home', async () => {
    const innerHome = join(dir, 'outer', 'personal-home');
    mkdirSync(join(dir, 'outer'), { recursive: true });
    const cap1 = { out: [] as string[], err: [] as string[] };
    assert.equal(await profileCommand(['create', 'personal', '--home', innerHome], makeDeps(cap1)), 0);

    const outerHome = join(dir, 'outer');
    const cap2 = { out: [] as string[], err: [] as string[] };
    const code = await profileCommand(['create', 'work', '--home', outerHome], makeDeps(cap2));
    assert.equal(code, 1, `expected refusal, got ${code}`);
    assert.ok(cap2.err.some((l) => l.includes('overlaps')), `err: ${cap2.err.join(' | ')}`);
  });
});
