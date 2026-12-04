import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Pure unit tests for the coexistence engine (Wave C WP-C2). Each case gets
// its OWN temp PA_HOME (registry + snapshots live under it) so no test reads
// another's registry rows — paHome() resolves process.env.PA_HOME dynamically
// at every call, so swapping it per-test is the isolation mechanism.
import {
  applyAdditive,
  KeyCollisionError,
  list,
  restore,
  snapshotConfig,
  listForDoctor,
  coexistenceRegistryPath,
  coexistenceSnapshotsDir,
} from '../src/lib/coexistence.js';

describe('coexistence engine', () => {
  let paHomeDir: string;
  const savedPaHome = process.env.PA_HOME;

  afterEach(() => {
    if (paHomeDir) rmSync(paHomeDir, { recursive: true, force: true });
    process.env.PA_HOME = savedPaHome;
    paHomeDir = undefined as unknown as string;
  });

  function freshHome(): string {
    paHomeDir = mkdtempSync(join(tmpdir(), 'coexist-engine-'));
    process.env.PA_HOME = paHomeDir;
    return paHomeDir;
  }

  it('empty registry lists as zero entries', async () => {
    freshHome();
    assert.deepEqual(await list(), []);
    assert.deepEqual(await listForDoctor(), []);
  });

  it('snapshotConfig copies pre-edit bytes; missing surface snapshots as a 0-byte marker', async () => {
    const home = freshHome();
    const surface = join(home, 'surface-a.json');
    writeFileSync(surface, '{"a":1}\n', 'utf8');
    const snap = await snapshotConfig(surface);
    assert.equal(readFileSync(snap, 'utf8'), '{"a":1}\n');
    const missing = join(home, 'surface-missing.json');
    const snap2 = await snapshotConfig(missing);
    assert.ok(existsSync(snap2));
    assert.equal(readFileSync(snap2, 'utf8'), '');
  });

  it('additive apply lands new keys beside existing content and appends one registry row', async () => {
    const home = freshHome();
    const surface = join(home, 'surface-b.json');
    writeFileSync(surface, JSON.stringify({ existing: { keep: true }, keepMe: 'yes' }), 'utf8');
    const r = await applyAdditive('claude', surface, [
      { key: 'existing.newkey', value: { x: 1 } },
      { key: 'added', value: 'v' },
    ]);
    assert.deepEqual(r, { added: ['existing.newkey', 'added'], collided: [] });
    const cfg = JSON.parse(readFileSync(surface, 'utf8'));
    assert.deepEqual(cfg.existing, { keep: true, newkey: { x: 1 } });
    assert.equal(cfg.keepMe, 'yes');
    assert.equal(cfg.added, 'v');
    const entries = await list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].mode, 'registry-restore');
    assert.deepEqual(entries[0].addedKeys, ['existing.newkey', 'added']);
    assert.ok(entries[0].snapshot.startsWith(coexistenceSnapshotsDir()));
    assert.ok(entries[0].id.startsWith('claude-'));
  });

  it('collision throws KeyCollisionError and leaves the file byte-identical (never overwrite)', async () => {
    const home = freshHome();
    const surface = join(home, 'surface-c.json');
    const original = '{"keep":"user-owned"}\n';
    writeFileSync(surface, original, 'utf8');
    await assert.rejects(
      () =>
        applyAdditive('codex', surface, [
          { key: 'keep', value: 'pa-version' },
          { key: 'fresh', value: 1 },
        ]),
      KeyCollisionError,
    );
    assert.equal(readFileSync(surface, 'utf8'), original, 'config bytes unchanged after collision');
    // Nothing was registered either — a refused apply registers no row.
    assert.deepEqual(await list(), []);
    // ...and only-new keys apply cleanly afterwards.
    await applyAdditive('codex', surface, [{ key: 'fresh', value: 1 }]);
    assert.equal(JSON.parse(readFileSync(surface, 'utf8')).fresh, 1);
  });

  it('JSONC surfaces (comments + trailing commas) parse and rewrite as JSON', async () => {
    const home = freshHome();
    const surface = join(home, 'opencode.jsonc');
    writeFileSync(surface, '{\n  // opencode config\n  "theme": "dark",\n}\n', 'utf8');
    await applyAdditive('opencode', surface, [{ key: 'mcp.pa', value: { url: 'stdio' } }]);
    const cfg = JSON.parse(readFileSync(surface, 'utf8'));
    assert.equal(cfg.theme, 'dark');
    assert.deepEqual(cfg.mcp.pa, { url: 'stdio' });
  });

  it('restore returns byte-identical bytes and spends the registry row', async () => {
    const home = freshHome();
    const surface = join(home, 'surface-d.json');
    const original = '{"user":"data","nested":{"v":2}}\n';
    writeFileSync(surface, original, 'utf8');
    const before = readFileSync(surface);
    await applyAdditive('devin', surface, [{ key: 'pa.added', value: true }]);
    const res = await restore((await list())[0].id);
    assert.equal(res.byteIdentical, true);
    assert.equal(readFileSync(surface).equals(before), true);
    assert.deepEqual(await list(), [], 'registry row spent after restore');
  });

  it('absence restore removes a surface PA created from nothing', async () => {
    freshHome();
    const surface = join(paHomeDir, 'surface-e.json');
    await applyAdditive('claude', surface, [{ key: 'new', value: 1 }]);
    assert.ok(existsSync(surface));
    const res = await restore((await list())[0].id);
    assert.equal(res.byteIdentical, true);
    assert.equal(existsSync(surface), false);
    assert.deepEqual(await list(), []);
  });

  it('restore of an unknown id throws; registry path sits under PA_HOME', async () => {
    const home = freshHome();
    await assert.rejects(() => restore('no-such-id'));
    assert.ok(coexistenceRegistryPath().startsWith(home));
  });

  it('listForDoctor degrades to [] when the registry file is corrupt', async () => {
    const home = freshHome();
    writeFileSync(coexistenceRegistryPath(), 'not-json{', 'utf8');
    assert.deepEqual(await listForDoctor(), []);
    rmSync(coexistenceRegistryPath(), { force: true });
  });

  // --- per-apply snapshots: two applies on one surface restore independently ---
  async function twoApplies(): Promise<{ surface: string; original: Buffer; afterFirst: Buffer; ids: string[] }> {
    const home = freshHome();
    const surface = join(home, 'settings-twice.json');
    writeFileSync(surface, '{"user":"data"}\n', 'utf8');
    const original = readFileSync(surface);
    await applyAdditive('claude', surface, [{ key: 'mcpServers.pa-mcp', value: { command: 'pa' } }]);
    const afterFirst = readFileSync(surface);
    await applyAdditive('claude', surface, [{ key: 'hooks.Stop', value: [{ hooks: [] }] }]);
    const ids = (await list()).map((e) => e.id);
    assert.equal(ids.length, 2);
    return { surface, original, afterFirst, ids };
  }

  it('two applies on one surface: restoring the OLDER row after the newer yields the original bytes', async () => {
    const { surface, original, afterFirst, ids } = await twoApplies();
    const newer = await restore(ids[1]);
    assert.equal(newer.byteIdentical, true);
    assert.equal(readFileSync(surface).equals(afterFirst), true, 'newest row restores to post-first-apply bytes');
    const older = await restore(ids[0]);
    assert.equal(older.byteIdentical, true);
    assert.equal(readFileSync(surface).equals(original), true, 'older row restores the ORIGINAL pre-apply bytes');
  });

  it('two applies on one surface: restoring OLDER first then NEWER also lands byte-identical to each row pre-apply state', async () => {
    const { surface, original, ids } = await twoApplies();
    const older = await restore(ids[0]);
    assert.equal(older.byteIdentical, true);
    assert.equal(readFileSync(surface).equals(original), true);
    const newer = await restore(ids[1]);
    assert.equal(newer.byteIdentical, true);
  });

  it('legacy registry row pointing at the per-surface snapshot name still restores', async () => {
    const home = freshHome();
    const surface = join(home, 'legacy.json');
    writeFileSync(surface, '{"a":1}\n', 'utf8');
    const original = readFileSync(surface);
    const snap = await snapshotConfig(surface);
    writeFileSync(surface, '{"a":1,"pa":2}\n', 'utf8');
    writeFileSync(
      coexistenceRegistryPath(),
      JSON.stringify({ entries: [{ id: 'legacy-1', cli: 'claude', surface, mode: 'registry-restore', snapshot: snap, addedKeys: ['pa'], timestamp: 't' }] }),
      'utf8',
    );
    assert.equal((await restore('legacy-1')).byteIdentical, true);
    assert.equal(readFileSync(surface).equals(original), true);
  });

  // --- AI-264 WP-4: array-append mode (hooks are arrays) ---
  it('array-append: an array value APPENDS beside an existing array; row records priorArrayLength; restore is byte-identical', async () => {
    const home = freshHome();
    const surface = join(home, 'settings-arr.json');
    const original = '{\n  "hooks": {\n    "Stop": [\n      {\n        "hooks": [{ "type": "command", "command": "user-hook" }]\n      }\n    ]\n  }\n}\n';
    writeFileSync(surface, original, 'utf8');
    const before = readFileSync(surface);
    const mine = { hooks: [{ type: 'command', command: 'pa-hook' }] };
    const r = await applyAdditive('claude', surface, [
      { key: 'hooks.Stop', value: [mine] },
      { key: 'hooks.SessionStart', value: [mine] },
    ]);
    assert.deepEqual(r, { added: ['hooks.Stop', 'hooks.SessionStart'], collided: [] });
    const cfg = JSON.parse(readFileSync(surface, 'utf8'));
    assert.equal(cfg.hooks.Stop.length, 2, 'appended beside the user entry');
    assert.equal(cfg.hooks.Stop[0].hooks[0].command, 'user-hook', 'user entry stays first and intact');
    assert.deepEqual(cfg.hooks.Stop[1], mine);
    assert.deepEqual(cfg.hooks.SessionStart, [mine], 'absent key is created as the array');
    const rows = await list();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].priorArrayLength, { 'hooks.Stop': 1, 'hooks.SessionStart': 0 });
    const res = await restore(rows[0].id);
    assert.equal(res.byteIdentical, true);
    assert.equal(readFileSync(surface).equals(before), true, 'truncated back to the prior bytes');
    assert.deepEqual(await list(), []);
  });

  it('duplicate-id rows (same keys appended twice): restore unwinds NEWEST-first (LIFO)', async () => {
    const home = freshHome();
    const surface = join(home, 'settings-dup.json');
    const original = '{"hooks":{"Stop":[]}}\n';
    writeFileSync(surface, original, 'utf8');
    const mine = { hooks: [{ type: 'command', command: 'pa-hook' }] };
    await applyAdditive('claude', surface, [{ key: 'hooks.Stop', value: [mine] }]);
    const afterFirst = readFileSync(surface);
    await applyAdditive('claude', surface, [{ key: 'hooks.Stop', value: [mine] }]);
    const rows = await list();
    assert.equal(rows.length, 2, 'two appends of the same keys land two rows');
    assert.equal(rows[0].id, rows[1].id, 'duplicate id by design (same cli+surface+keys)');
    // Newest first: undoes only the second append; the first append survives.
    const res1 = await restore(rows[0].id);
    assert.equal(res1.byteIdentical, true);
    assert.equal(readFileSync(surface).equals(afterFirst), true, 'restore picked the NEWEST snapshot (post-first-append bytes), not the original');
    const left = await list();
    assert.equal(left.length, 1, 'only the restored row is spent');
    const res2 = await restore(rows[0].id);
    assert.equal(res2.byteIdentical, true);
    assert.equal(readFileSync(surface).equals(Buffer.from(original, 'utf8')), true, 'second restore reaches the original bytes');
    assert.deepEqual(await list(), []);
  });

  it('array-append: a map-shaped existing value at the key still raises KeyCollisionError (never overwrite)', async () => {
    const home = freshHome();
    const surface = join(home, 'settings-map.json');
    const original = '{"hooks":{"Stop":{"user":"map"}}}\n';
    writeFileSync(surface, original, 'utf8');
    await assert.rejects(
      () => applyAdditive('claude', surface, [{ key: 'hooks.Stop', value: [{ x: 1 }] }]),
      KeyCollisionError,
    );
    assert.equal(readFileSync(surface, 'utf8'), original);
    assert.deepEqual(await list(), []);
    // map value onto an existing array also collides (shapes never mix)
    writeFileSync(surface, '{"hooks":{"Stop":[1]}}\n', 'utf8');
    await assert.rejects(
      () => applyAdditive('claude', surface, [{ key: 'hooks.Stop', value: { x: 1 } }]),
      KeyCollisionError,
    );
  });

  it('non-array applies carry no priorArrayLength on the row', async () => {
    const home = freshHome();
    const surface = join(home, 'plain.json');
    writeFileSync(surface, '{}\n', 'utf8');
    await applyAdditive('claude', surface, [{ key: 'a.b', value: 1 }]);
    assert.equal((await list())[0].priorArrayLength, undefined);
  });
});
