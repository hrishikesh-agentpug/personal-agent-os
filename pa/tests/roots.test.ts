import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileRootError, SUPPORTED_PROFILE_CONTRACT, PROFILE_MANIFEST, resolveRoots, resetRootsCacheForTests } from '../src/lib/roots.js';

function tmp(): string { return realpathSync.native(mkdtempSync(join(tmpdir(), 'roots-unit-'))); }

test('constants match the contract', () => {
  assert.equal(SUPPORTED_PROFILE_CONTRACT, 1);
  assert.equal(PROFILE_MANIFEST, 'pa-profile.json');
});

test('ProfileRootError message is prefixed with its code', async () => {
  resetRootsCacheForTests();
  const base = tmp();
  try {
    mkdirSync(join(base, 'pa', 'dist'), { recursive: true });
    writeFileSync(join(base, 'pa', 'package.json'), '{}');
    const cfg = join(base, 'config.yaml');
    writeFileSync(cfg, '');
    await assert.rejects(
      resolveRoots(join(base, 'pa', 'dist', 'x.js'), { env: { PA_PROFILE_ROOT: join(base, 'nope') }, configPath: cfg }),
      (e: unknown) => e instanceof ProfileRootError && e.code === 'PROFILE_ROOT_MISSING' && e.message.startsWith('PROFILE_ROOT_MISSING: '),
    );
  } finally { rmSync(base, { recursive: true, force: true }); }
});
