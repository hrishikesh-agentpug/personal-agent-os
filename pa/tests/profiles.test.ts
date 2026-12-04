// Profiles wave Phase 2, WP-02 (T1) — lib/profiles.ts, all temp-home.
// machineIndexPath / index round-trip + tolerant read / deriveViPort
// determinism + collision probe / readProfileBlockSync round-trip + guards /
// appendProfileBlockSync duplicate-key guard + CRLF tolerance /
// spliceVoiceInboxPortSync insert+replace+refuse / resolveProfileCliEnvSync.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import os from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_CONFIG } from '../src/commands/init.js';
// @ts-ignore — red-first accommodation (WP-02 G1): the module does not exist
// until this WP implements it; suppressing TS2307 lets the test file emit so
// the red run fails at runtime (MODULE_NOT_FOUND), not at compile time. NOTE:
// TS2307 fires on the module-specifier line, so this import stays single-line —
// the directive only suppresses diagnostics on the line right after the comment.
import { PROFILE_NAME_RE, machineIndexPath, pathsEqual, pathContainsOrEqual, pathsOverlap, readMachineIndex, writeMachineIndex, deriveViPort, readProfileBlockSync, resolveProfileCliEnvSync, appendProfileBlockSync, spliceVoiceInboxPortSync, type MachineIndex } from '../src/lib/profiles.js';

let dir = '';
let userHome = '';
let home = '';
const prevPaHome = process.env.PA_HOME;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pa-profiles-lib-'));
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

function configFile(): string {
  return join(home, 'config.yaml');
}

function basePort(name: string): number {
  return 8900 + (createHash('sha1').update(name).digest().readUInt32BE(0) % 96);
}

describe('machineIndexPath', () => {
  it('ends .pa-profiles.json under the given user home', () => {
    assert.equal(machineIndexPath(userHome), join(userHome, '.pa-profiles.json'));
    assert.equal(machineIndexPath(), join(userHome, '.pa-profiles.json'));
  });
});

describe('machine index read/write', () => {
  it('absent index reads as the empty map', () => {
    assert.deepStrictEqual(readMachineIndex(machineIndexPath(userHome)), { version: 1, profiles: {} });
  });

  it('round-trip write → read', () => {
    const p = machineIndexPath(userHome);
    const idx: MachineIndex = {
      version: 1,
      profiles: { work: { paHome: 'D:/x/work', viPort: 8901, machine: 'testbox', createdAt: '2026-11-13T00:00:00.000Z' } },
    };
    writeMachineIndex(idx, p);
    const back = readMachineIndex(p);
    assert.equal(back.version, 1);
    assert.deepStrictEqual(back.profiles['work'], idx.profiles['work']);
  });

  it('corrupt JSON → empty map + no throw (can-fail: tolerant read)', () => {
    const p = machineIndexPath(userHome);
    writeFileSync(p, '{not json', 'utf8');
    assert.deepStrictEqual(readMachineIndex(p), { version: 1, profiles: {} });
  });

  it('non-object profiles member → empty map', () => {
    const p = machineIndexPath(userHome);
    writeFileSync(p, JSON.stringify({ version: 1, profiles: [1, 2, 3] }), 'utf8');
    assert.deepStrictEqual(readMachineIndex(p), { version: 1, profiles: {} });
  });
});

describe('deriveViPort', () => {
  it('is deterministic across calls and inside the 8900..8996 band', () => {
    const idx: MachineIndex = { version: 1, profiles: {} };
    for (const name of ['work', 'personal', 'a', 'zz-top']) {
      const p1 = deriveViPort(name, idx);
      const p2 = deriveViPort(name, idx);
      assert.equal(p1, p2, `non-deterministic for ${name}`);
      assert.ok(p1 >= 8900 && p1 <= 8996, `port ${p1} out of band for ${name}`);
    }
  });

  it('collision with a DIFFERENT entry claims +1', () => {
    const base = basePort('work');
    const idx: MachineIndex = {
      version: 1,
      profiles: { other: { paHome: 'D:/other', viPort: base, machine: 'm', createdAt: 't' } },
    };
    assert.equal(deriveViPort('work', idx), base + 1);
  });

  it('multiple collisions probe upward; the same name with different index contents differs', () => {
    const base = basePort('work');
    const empty: MachineIndex = { version: 1, profiles: {} };
    const idx: MachineIndex = {
      version: 1,
      profiles: {
        a: { paHome: 'D:/a', viPort: base, machine: 'm', createdAt: 't' },
        b: { paHome: 'D:/b', viPort: base + 1, machine: 'm', createdAt: 't' },
      },
    };
    assert.equal(deriveViPort('work', empty), base);
    assert.equal(deriveViPort('work', idx), base + 2);
  });

  it("an entry for the SAME name is not a collision (idempotent re-derive)", () => {
    const base = basePort('work');
    const idx: MachineIndex = {
      version: 1,
      profiles: { work: { paHome: 'D:/w', viPort: base, machine: 'm', createdAt: 't' } },
    };
    assert.equal(deriveViPort('work', idx), base);
  });
});

describe('readProfileBlockSync', () => {
  it('DEFAULT_CONFIG-shaped file → null', () => {
    writeFileSync(configFile(), DEFAULT_CONFIG, 'utf8');
    assert.equal(readProfileBlockSync(configFile()), null);
  });

  it('absent file → null', () => {
    assert.equal(readProfileBlockSync(join(dir, 'no-such-config.yaml')), null);
  });

  it('written block round-trips incl. cli_env', () => {
    writeFileSync(configFile(), DEFAULT_CONFIG, 'utf8');
    appendProfileBlockSync(configFile(), {
      name: 'work',
      machine: 'mac',
      services: ['voice-inbox', 'catchup'],
      cli_env: { CLAUDE_CONFIG_DIR: 'D:/h/cli-config/claude', EXTRA: 'a b' },
    });
    const block = readProfileBlockSync(configFile());
    assert.deepStrictEqual(block, {
      name: 'work',
      machine: 'mac',
      services: ['voice-inbox', 'catchup'],
      cli_env: { CLAUDE_CONFIG_DIR: 'D:/h/cli-config/claude', EXTRA: 'a b' },
    });
  });

  it('malformed name ("Bad Name") → null', () => {
    writeFileSync(configFile(), 'profile:\n  name: "Bad Name"\n', 'utf8');
    assert.equal(readProfileBlockSync(configFile()), null);
  });

  it('non-mapping profile: → null', () => {
    writeFileSync(configFile(), 'profile: yes\n', 'utf8');
    assert.equal(readProfileBlockSync(configFile()), null);
  });

  it('cli_env with a non-string value → dropped + warn path taken', () => {
    writeFileSync(configFile(), 'profile:\n  name: "work"\n  cli_env:\n    A: "x"\n    N: 5\n', 'utf8');
    const errLines: string[] = [];
    mock.method(console, 'error', (...a: unknown[]) => { errLines.push(a.map(String).join(' ')); });
    const block = readProfileBlockSync(configFile());
    assert.deepStrictEqual(block?.cli_env, { A: 'x' });
    assert.ok(
      errLines.some((l) => l.includes('cli_env')),
      `expected a warn naming cli_env, got: ${errLines.join(' | ') || '(no warn captured)'}`,
    );
  });
});

describe('appendProfileBlockSync', () => {
  it('throws when a top-level ^profile: key already exists (can-fail: duplicate-key guard)', () => {
    writeFileSync(configFile(), 'voice_inbox:\n  inbox_topic: "0_0"\nprofile:\n  name: "work"\n', 'utf8');
    assert.throws(
      () => appendProfileBlockSync(configFile(), { name: 'second' }),
      /already carries a profile: block/,
    );
  });

  it("reuses the file's CRLF EOL", () => {
    writeFileSync(configFile(), 'voice_inbox:\r\n  inbox_topic: "0_0"\r\n', 'utf8');
    appendProfileBlockSync(configFile(), { name: 'work' });
    const text = readFileSync(configFile(), 'utf8');
    assert.ok(text.includes('profile:\r\n'), `expected CRLF block, got: ${JSON.stringify(text.slice(-200))}`);
  });
});

describe('spliceVoiceInboxPortSync', () => {
  it('inserts `  port:` immediately after the voice_inbox: header', () => {
    writeFileSync(configFile(), 'voice_inbox:\n  inbox_topic: "0_0"\nchannels:\n  pwa:\n    enabled: true\n', 'utf8');
    spliceVoiceInboxPortSync(configFile(), 8945);
    const text = readFileSync(configFile(), 'utf8');
    const headerIdx = text.indexOf('voice_inbox:');
    const portIdx = text.indexOf('  port: 8945');
    const channelsIdx = text.indexOf('\nchannels:');
    assert.ok(portIdx > headerIdx && portIdx < channelsIdx, `port splice landed outside the block:\n${text}`);
    const parsed = parseYaml(text) as { voice_inbox: { port: number } };
    assert.equal(parsed.voice_inbox.port, 8945);
  });

  it('second call REPLACES the value — no duplicate port: lines', () => {
    writeFileSync(configFile(), DEFAULT_CONFIG, 'utf8');
    spliceVoiceInboxPortSync(configFile(), 8945);
    spliceVoiceInboxPortSync(configFile(), 8901);
    const text = readFileSync(configFile(), 'utf8');
    const block = text.slice(text.indexOf('\nvoice_inbox:'));
    const portLines = block.match(/^ {2}port:/gm) ?? [];
    assert.equal(portLines.length, 1, `expected exactly one port: line, got:\n${block}`);
    const parsed = parseYaml(text) as { voice_inbox: { port: number } };
    assert.equal(parsed.voice_inbox.port, 8901);
  });

  it('a port: under a DIFFERENT block is never touched', () => {
    writeFileSync(configFile(), 'voice_inbox:\n  inbox_topic: "0_0"\nother:\n  port: 5\n', 'utf8');
    spliceVoiceInboxPortSync(configFile(), 8901);
    const text = readFileSync(configFile(), 'utf8');
    assert.ok(text.includes('other:\n  port: 5'), `foreign port was rewritten:\n${text}`);
    const parsed = parseYaml(text) as { voice_inbox: { port: number }; other: { port: number } };
    assert.equal(parsed.voice_inbox.port, 8901);
    assert.equal(parsed.other.port, 5);
  });

  it('no voice_inbox: block → throws (can-fail: missing-block refusal)', () => {
    writeFileSync(configFile(), 'channels:\n  pwa:\n    enabled: true\n', 'utf8');
    assert.throws(() => spliceVoiceInboxPortSync(configFile(), 8901), /voice_inbox/);
  });
});

describe('resolveProfileCliEnvSync', () => {
  it('absent block → {}', () => {
    writeFileSync(configFile(), DEFAULT_CONFIG, 'utf8');
    assert.deepStrictEqual(resolveProfileCliEnvSync(configFile()), {});
  });

  it('absent file → {}', () => {
    assert.deepStrictEqual(resolveProfileCliEnvSync(join(dir, 'missing.yaml')), {});
  });

  it('with block → exact map', () => {
    writeFileSync(configFile(), DEFAULT_CONFIG, 'utf8');
    appendProfileBlockSync(configFile(), { name: 'work', cli_env: { X: 'y', Z: '1' } });
    assert.deepStrictEqual(resolveProfileCliEnvSync(configFile()), { X: 'y', Z: '1' });
  });
});

describe('PROFILE_NAME_RE', () => {
  it('accepts lowercase-alnum+dash names, rejects others', () => {
    assert.ok(PROFILE_NAME_RE.test('work'));
    assert.ok(PROFILE_NAME_RE.test('a'));
    assert.ok(PROFILE_NAME_RE.test('work-mac-2'));
    assert.ok(!PROFILE_NAME_RE.test('Bad Name'));
    assert.ok(!PROFILE_NAME_RE.test('-lead'));
    assert.ok(!PROFILE_NAME_RE.test('UPPER'));
    assert.ok(!PROFILE_NAME_RE.test('x'.repeat(32)));
  });
});

describe('pathsEqual (deep-recheck F-A: alias-aware home-collision guard)', () => {
  it('same path with .-segment resolves equal; different paths unequal', () => {
    const a = join(home, 'sub', 'x');
    const b = join(home, 'sub', '.', 'x');
    assert.ok(pathsEqual(a, b));
    assert.ok(!pathsEqual(a, join(home, 'sub', 'y')));
  });

  it('case-variant spelling of an EXISTING dir is equal on win32/darwin, unequal on case-sensitive POSIX', () => {
    const base = join(dir, 'CaseHome');
    mkdirSync(base, { recursive: true });
    const variant = join(dir, 'CASEHOME');
    // win32 + default-insensitive darwin: variant resolves to the SAME dir →
    // equal. Case-sensitive POSIX (linux CI): variant is a DIFFERENT path →
    // unequal (refusing there would be a false positive, so it must not).
    const expected = process.platform === 'win32' || process.platform === 'darwin';
    assert.equal(pathsEqual(base, variant), expected, `${base} vs ${variant} on ${process.platform}`);
  });

  it('a NON-existent path still compares case-folded on win32 (guard works pre-creation)', { skip: process.platform !== 'win32' }, () => {
    const a = join(dir, 'NoSuchHome');
    const b = join(dir, 'NOSUCHHOME');
    assert.ok(pathsEqual(a, b));
  });
});

describe('pathsOverlap / pathContainsOrEqual (deep-recheck F-G: containment wall)', () => {
  it('nested path is contained; sibling is not; equal counts', () => {
    const outer = join(home, 'personal');
    const inner = join(home, 'personal', 'work');
    const sib = join(home, 'work');
    mkdirSync(outer, { recursive: true });
    assert.ok(pathContainsOrEqual(outer, inner), 'inner inside outer');
    assert.ok(pathContainsOrEqual(outer, outer), 'equal counts as contained');
    assert.ok(!pathContainsOrEqual(outer, sib), 'sibling is not contained');
    assert.ok(pathsOverlap(outer, inner) && pathsOverlap(inner, outer), 'overlap is bidirectional');
    assert.ok(!pathsOverlap(outer, sib), 'siblings do not overlap');
  });

  it('a case-variant nested spelling still counts on win32', { skip: process.platform !== 'win32' }, () => {
    const outer = join(home, 'PersonalHome');
    mkdirSync(outer, { recursive: true });
    const innerVariant = join(home, 'PERSONALHOME', 'work');
    assert.ok(pathContainsOrEqual(outer, innerVariant));
    assert.ok(pathsOverlap(outer, innerVariant));
  });
});
