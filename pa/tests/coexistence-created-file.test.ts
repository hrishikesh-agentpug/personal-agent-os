import './test-env-guard.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  applyAdditive,
  createRegisteredFile,
  FileCollisionError,
  list,
  removeRegisteredFile,
  restore,
} from '../src/lib/coexistence.js';
import { coexistenceUntouchedCheck } from '../src/commands/verify-install.js';

let home: string;
const tempDirs: string[] = [];

async function freshHome(): Promise<string> {
  home = await createTempPaHome();
  tempDirs.push(home);
  return home;
}

after(async () => {
  for (const d of tempDirs) await cleanup(d);
});

describe('coexistence created-file mode', () => {
  it('createRegisteredFile writes the content and appends one created-file row with a 0-byte snapshot', async () => {
    await freshHome();
    const surface = join(home, 'claude-skills', 'pa-demo', 'SKILL.md');
    const entry = await createRegisteredFile('claude', surface, 'hello\n');
    assert.equal(existsSync(surface), true);
    assert.equal(await readFile(surface, 'utf8'), 'hello\n');
    assert.equal(entry.mode, 'created-file');
    assert.equal(entry.cli, 'claude');
    assert.deepEqual(entry.addedKeys, []);
    const rows = await list();
    const mine = rows.filter((r) => r.surface === surface);
    assert.equal(mine.length, 1);
    const snapBytes = await readFile(entry.snapshot);
    assert.equal(snapBytes.length, 0);
  });

  it('createRegisteredFile refuses an existing file and leaves its bytes unchanged', async () => {
    await freshHome();
    const surface = join(home, 'claude-skills', 'pa-user', 'SKILL.md');
    await createRegisteredFile('claude', surface, 'pa bytes\n');
    const before = await readFile(surface, 'utf8');
    await assert.rejects(
      () => createRegisteredFile('claude', surface, 'other\n'),
      (err: unknown) => err instanceof FileCollisionError,
    );
    assert.equal(await readFile(surface, 'utf8'), before);
  });

  it('restore(id) of a created-file row deletes the file and its now-empty parent dir and spends the row', async () => {
    await freshHome();
    const surface = join(home, 'claude-skills', 'pa-demo', 'SKILL.md');
    const entry = await createRegisteredFile('claude', surface, 'x\n');
    const result = await restore(entry.id);
    assert.equal(result.byteIdentical, true);
    assert.equal(existsSync(surface), false);
    assert.equal(existsSync(dirname(surface)), false);
    const rows = await list();
    assert.equal(rows.some((r) => r.id === entry.id), false);
  });

  it('removeRegisteredFile without a row deletes a file and its empty parent; returns false when nothing exists', async () => {
    await freshHome();
    const surface = join(home, 'claude-skills', 'pa-manual', 'SKILL.md');
    // Nothing exists at all → false.
    assert.equal(await removeRegisteredFile(surface), false);
    // A file with no registry row (e.g. a leftover) → removed, true.
    const { mkdir, writeFile } = await import('fs/promises');
    await mkdir(dirname(surface), { recursive: true });
    await writeFile(surface, 'leftover\n', 'utf8');
    assert.equal(await removeRegisteredFile(surface), true);
    assert.equal(existsSync(surface), false);
    assert.equal(existsSync(dirname(surface)), false);
    // Still nothing → false again.
    assert.equal(await removeRegisteredFile(surface), false);
  });

  it('a second create for the same path after removal does not duplicate rows', async () => {
    await freshHome();
    const surface = join(home, 'claude-skills', 'pa-demo', 'SKILL.md');
    const first = await createRegisteredFile('claude', surface, 'one\n');
    await restore(first.id);
    await createRegisteredFile('claude', surface, 'two\n');
    const rows = await list();
    assert.equal(rows.filter((r) => r.surface === surface).length, 1);
  });

  it('coexistenceUntouchedCheck passes a created-file markdown row', async () => {
    await freshHome();
    const surface = join(home, 'claude-skills', 'pa-demo', 'SKILL.md');
    const entry = await createRegisteredFile('claude', surface, '# stub\n');
    const check = await coexistenceUntouchedCheck([entry]);
    assert.equal(check.status, 'PASS');
    assert.equal(check.id, 'coexistence-untouched');
    assert.ok(check.detail.includes('1 registered surface(s)'));
  });

  it('coexistenceUntouchedCheck still fails an unregistered JSON key change on a registry-restore row', async () => {
    await freshHome();
    const surface = join(home, 'scratch-surface.json');
    const { writeFile } = await import('fs/promises');
    await writeFile(surface, JSON.stringify({ user: { keep: 'yes' } }, null, 2) + '\n', 'utf8');
    await applyAdditive('claude', surface, [{ key: 'pa.added', value: true }]);
    // Unregistered change: rewrite an existing key's value.
    await writeFile(surface, JSON.stringify({ user: { keep: 'CHANGED' }, pa: { added: true } }, null, 2) + '\n', 'utf8');
    const rows = await list();
    const mine = rows.find((r) => r.surface === surface);
    assert.ok(mine);
    const check = await coexistenceUntouchedCheck([mine]);
    assert.equal(check.status, 'FAIL');
    assert.ok(check.detail.includes(`changed:user.keep`) || check.detail.includes(`${mine.id}:changed:`));
  });
});

