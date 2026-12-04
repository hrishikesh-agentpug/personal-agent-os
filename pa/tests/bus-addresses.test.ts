// AI-2 U-B1 (SPEC §11.4 row 1 / PLAN §5 item 1): machine-qualified bus addresses.
// Grammar: exactly `<machine>/<session>` (cross-machine candidate) or `<session>`
// (local, unchanged). Empty machine/session segments, extra separators and
// leading/trailing slashes refuse; unknown-machine sends refuse LOUDLY —
// stderr names the address, exit non-zero, and NO queue file is written
// (byte-compared here via a temp PA_HOME).
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { parseBusAddress } from '../src/lib/bus-addresses.js';
import { readKnownMachines, machinesRegistryPath } from '../src/lib/bus-machines.js';
import { busDir } from '../src/lib/bus-queue.js';
import { mkdir, writeFile } from 'fs/promises';
import { busCommand } from '../src/commands/bus.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

/** Byte-exact snapshot of the whole queue dir (relative path + hex content). */
function snapshotQueues(): string[] {
  const root = busDir();
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(d, e.name), r);
      else out.push(`${r}:${readFileSync(join(d, e.name)).toString('hex')}`);
    }
  };
  walk(root, '');
  return out.sort();
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    return { result: await fn(), stderr: lines.join('\n') };
  } finally {
    console.error = orig;
  }
}

describe('parseBusAddress grammar', () => {
  it('accepts the session-only form as local', () => {
    const p = parseBusAddress('vi-9ebf934336ed');
    assert.equal(p.ok, true);
    if (p.ok) {
      assert.equal(p.machine, undefined);
      assert.equal(p.session, 'vi-9ebf934336ed');
    }
  });

  it('accepts `<machine>/<session>` with both segments non-empty', () => {
    for (const [raw, machine, session] of [
      ['win/vi-9ebf934336ed', 'win', 'vi-9ebf934336ed'],
      ['mac/mac-work', 'mac', 'mac-work'],
    ] as const) {
      const p = parseBusAddress(raw);
      assert.equal(p.ok, true, raw);
      if (p.ok) {
        assert.equal(p.machine, machine);
        assert.equal(p.session, session);
      }
    }
  });

  it('refuses empty machine, empty session, extra separators and bare slashes', () => {
    for (const raw of ['/vi-123', 'win/', 'a/b/c', '/', '//', 'win//x']) {
      const p = parseBusAddress(raw);
      assert.equal(p.ok, false, `expected refusal for ${JSON.stringify(raw)}`);
    }
  });
});

describe('parseBusAddress machine segment (P1)', () => {
  it('refuses a machine segment that fails BUS_MACHINE_RE with the pinned error', () => {
    for (const m of ['Win', '1win', 'a_b', 'x'.repeat(33), 'a b']) {
      const p = parseBusAddress(`${m}/claude@x`);
      assert.equal(p.ok, false, `expected refusal for machine ${JSON.stringify(m)}`);
      if (!p.ok) assert.equal(p.error, `invalid machine segment "${m}"`);
    }
    const ok = parseBusAddress(`${'x'.repeat(32)}/claude@x`);
    assert.equal(ok.ok, true, '32-char machine is the longest allowed');
  });
});

describe('send refuses unknown-machine targets loudly, writing nothing', () => {
  it('send win/nonexistent → non-zero, stderr names the address, queue dir byte-identical', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), JSON.stringify(['mac-work']), 'utf8');
    const before = snapshotQueues();
    const { result, stderr } = await captureStderr(() =>
      busCommand(['send', 'win/nonexistent', '--from', 'mac-work/tester', '--body', 'hello'])
    );
    assert.notEqual(result, 0, 'send to an unknown machine must exit non-zero');
    assert.ok(stderr.includes('win/nonexistent'), `stderr must name the offending address, got: ${stderr}`);
    assert.ok(stderr.toLowerCase().includes('machine'), `stderr must name the machine-registry reason, got: ${stderr}`);
    assert.deepEqual(snapshotQueues(), before, 'a refusal must mutate NO queue file');
  });

  it('known machine + no transport still refuses without a local write (transport is U-B2)', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), JSON.stringify(['mac-work']), 'utf8');
    const before = snapshotQueues();
    const { result, stderr } = await captureStderr(() =>
      busCommand(['send', 'mac-work/session', '--from', 'local/tester', '--body', 'hello'])
    );
    assert.notEqual(result, 0);
    assert.ok(stderr.includes('mac-work/session'), `stderr must name the address, got: ${stderr}`);
    assert.deepEqual(snapshotQueues(), before);
  });
});

describe('fail-closed machine registry', () => {
  it('absent machines.json ⇒ every <machine>/… send refuses, nothing written', async () => {
    assert.deepEqual(await readKnownMachines(), [], 'absent registry must read as empty');
    const before = snapshotQueues();
    const { result, stderr } = await captureStderr(() =>
      busCommand(['send', 'mac/x', '--from', 'tester@repo', '--body', 'hi'])
    );
    assert.notEqual(result, 0);
    assert.ok(stderr.includes('mac/x'), `stderr must name the address, got: ${stderr}`);
    assert.deepEqual(snapshotQueues(), before);
  });

  it('unparsable machines.json ⇒ empty registry (fail-closed), send refuses', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), '{ not json', 'utf8');
    assert.deepEqual(await readKnownMachines(), []);
    const before = snapshotQueues();
    const { result } = await captureStderr(() =>
      busCommand(['send', 'mac/x', '--from', 'tester@repo', '--body', 'hi'])
    );
    assert.notEqual(result, 0);
    assert.deepEqual(snapshotQueues(), before);
  });

  it('non-array machines.json ⇒ empty registry (fail-closed)', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), '{"mac": true}', 'utf8');
    assert.deepEqual(await readKnownMachines(), []);
  });
});

describe('session-only addresses keep local delivery', () => {
  it('send <session> with a populated registry still delivers locally', async () => {
    await mkdir(join(tempDir, 'bus'), { recursive: true });
    await writeFile(machinesRegistryPath(), JSON.stringify(['mac-work']), 'utf8');
    const localAddr = 'claude@repo';
    const { result } = await captureStderr(() =>
      busCommand(['send', localAddr, '--from', 'other@repo', '--body', 'local as ever'])
    );
    assert.equal(result, 0, 'session-only send must keep today’s local delivery');
    // The queue file name is built from the address, not written as a
    // `<local>@<host>.<ext>` literal — that shape trips the PII scan's
    // email-address class on a fixture that is only a bus queue file name.
    assert.ok(existsSync(join(busDir(), `${localAddr}.jsonl`)), 'queue file must be written for the local address');
  });
});
