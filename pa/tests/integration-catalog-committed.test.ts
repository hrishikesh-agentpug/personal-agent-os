import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { readCatalog } from '../src/lib/integrations/catalog.js';
import { loadOperatorPatterns } from '../src/lib/provision.js';
import { walkUpToRepoRoot } from '../src/lib/git-root.js';
import { demoManifestYaml } from './integration-fixture.js';

// The committed public catalog is a non-compiled asset: it is NOT copied into
// dist by the build, so a literal `join(__dirname, '..', 'integrations', ...)`
// only resolves when the test runs beside the SOURCE (pa/tests). Tests run
// from pa/dist/tests — resolve the pa/ package root by walking up to the
// directory holding pa/package.json (works from both pa/tests and pa/dist/tests).
const COMMITTED_CATALOG = join(walkUpToRepoRoot(__dirname), 'pa', 'integrations', 'catalog');

describe('committed public catalog', () => {
  it('every committed public catalog entry validates', async () => {
    const { entries, problems } = await readCatalog({
      catalogDir: COMMITTED_CATALOG,
      overlayDir: join(tmpdir(), `absent-overlay-${Date.now().toString(36)}`),
      operatorPatterns: loadOperatorPatterns(),
    });
    assert.deepEqual(problems, []);
    assert.ok(existsSync(join(COMMITTED_CATALOG, 'README.md')), 'the catalog README.md must exist');
    void entries;
  });

  it('the validator refuses a private entry placed in the public catalog', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pa-pubcat-'));
    try {
      const text = [
        '---',
        demoManifestYaml({ visibility: 'private' }).trimEnd(),
        `repo: ${JSON.stringify('https://example.com/demo')}`,
        `ref: ${'1234567890abcdef1234567890abcdef12345678'}`,
        '---',
        '',
        'Demo integration provided by the test fixture.',
        '',
      ].join('\n');
      const fs = await import('fs/promises');
      await fs.writeFile(join(dir, 'demo.md'), text, 'utf8');
      const { problems } = await readCatalog({ catalogDir: dir, overlayDir: join(dir, 'absent-overlay'), operatorPatterns: [] });
      assert.equal(problems.length, 1);
      assert.equal(problems[0].fatal, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
