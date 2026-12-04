import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { basename, join, resolve } from 'path';
import { parse as parseYaml } from 'yaml';
import { createTempPaHome, cleanup } from './helpers.js';
import { demoManifestYaml } from './integration-fixture.js';
import {
  parseManifestYaml,
  validateManifest,
  validateCatalogEntry,
  readCatalog,
  catalogDir,
  overlayDir,
  resolveRepoUrl,
  manifestDrift,
  type IntegrationManifest,
} from '../src/lib/integrations/catalog.js';
import { loadOperatorPatterns } from '../src/lib/provision.js';

const HEX_WITH_NINE_DIGITS = '1234567890abcdef1234567890abcdef12345678';

function errs(overrides?: Record<string, unknown>): string[] {
  const text = demoManifestYaml(overrides);
  const res = validateManifest(parseYaml(text), text);
  return res.ok ? [] : res.errors;
}

function entryText(overrides: {
  manifestOverrides?: Record<string, unknown>;
  repo?: string;
  ref?: string;
  body?: string;
}): string {
  const repo = overrides.repo ?? 'https://example.com/demo';
  return [
    '---',
    demoManifestYaml(overrides.manifestOverrides).trimEnd(),
    `repo: ${JSON.stringify(repo)}`,
    `ref: ${overrides.ref ?? 'a'.repeat(40)}`,
    '---',
    '',
    overrides.body ?? 'Demo integration provided by the test fixture.',
    '',
  ].join('\n');
}

function entryResult(text: string, origin: 'public' | 'overlay', opts?: { operatorPatterns?: RegExp[] }) {
  return validateCatalogEntry(join(tmpdir(), 'demo.md'), text, origin, opts);
}

function entryErrors(text: string, origin: 'public' | 'overlay', opts?: { operatorPatterns?: RegExp[] }): string[] {
  const res = entryResult(text, origin, opts);
  return res.ok ? [] : res.errors;
}

describe('integration catalog', () => {
  let tempHome = '';
  beforeEach(async () => {
    tempHome = await createTempPaHome();
  });
  afterEach(async () => {
    await cleanup(tempHome);
  });

  it('parseManifestYaml accepts the demo manifest and normalizes timeout_s', () => {
    const parsed = parseManifestYaml(demoManifestYaml());
    assert.equal(parsed.ok, true);
    const expected: IntegrationManifest = {
      schema: 1,
      name: 'demo',
      when_to_use: 'A demo integration used by the test suite only.',
      visibility: 'public',
      placement_tier: 2,
      tos_review: 'not-required: test fixture',
      secrets: [],
      requires: [],
      health: { command: ['node', 'src/health.js'], timeout_s: 10 },
      skill: { name: 'demo-skill', path: 'skill/skill.md' },
      adapt: 'none',
    };
    assert.deepEqual(parsed.ok ? parsed.manifest : null, expected);

    // Absent timeout_s normalizes to 30; when_to_use/tos_review are trimmed.
    const normalized = parseManifestYaml(demoManifestYaml({
      health: { command: ['node', 'src/health.js'], timeout_s: undefined },
      when_to_use: '  A demo integration used by the test suite only.  ',
      tos_review: '  not-required: test fixture  ',
    }));
    assert.equal(normalized.ok, true);
    if (normalized.ok) {
      assert.equal(normalized.manifest.health.timeout_s, 30);
      assert.equal(normalized.manifest.when_to_use, 'A demo integration used by the test suite only.');
      assert.equal(normalized.manifest.tos_review, 'not-required: test fixture');
    }
  });

  it('rejects each field rule with its exact error', () => {
    assert.deepEqual(errs({ name: 'Bad_Name' }), ['name: must match ^[a-z][a-z0-9-]{1,31}$']);
    assert.deepEqual(errs({ when_to_use: 'short' }), ['when_to_use: one line of 20-160 characters']);
    assert.deepEqual(errs({ when_to_use: 'x'.repeat(161) }), ['when_to_use: one line of 20-160 characters']);
    assert.deepEqual(errs({ when_to_use: 'line one here which is long\nline two' }),
      ['when_to_use: one line of 20-160 characters']);
    assert.deepEqual(errs({ visibility: 'internal' }), ['visibility: must be public or private']);
    assert.deepEqual(errs({ placement_tier: 5 }), ['placement_tier: must be 1, 2, 3 or 4']);
    assert.deepEqual(errs({ tos_review: '' }), ['tos_review: one non-empty line of at most 300 characters']);
    assert.deepEqual(errs({ secrets: 'none' }), ['secrets: must be a list of secret names']);
    assert.deepEqual(errs({ requires: ['npm:foo'] }),
      ['requires[0]: must be bin:<cmd>[|<cmd>] or integration:<name>']);
    assert.deepEqual(errs({ requires: ['integration:demo'] }),
      ['requires[0]: an integration cannot require itself']);
    assert.deepEqual(errs({ health: { command: [], timeout_s: 10 } }),
      ['health.command: a non-empty list whose first item is {python} or a bare command name']);
    assert.deepEqual(errs({ health: { command: ['/usr/bin/node', 'src/health.js'], timeout_s: 10 } }),
      ['health.command: a non-empty list whose first item is {python} or a bare command name']);
    assert.deepEqual(errs({ health: { command: ['node', 'src/health.js'], timeout_s: 0 } }),
      ['health.timeout_s: must be an integer from 1 to 120']);
    assert.deepEqual(errs({ health: { command: ['node', 'src/health.js'], timeout_s: 121 } }),
      ['health.timeout_s: must be an integer from 1 to 120']);
    assert.deepEqual(errs({ skill: { name: 'demo-skill', path: '../x.md' } }),
      ['skill.path: a relative .md path inside the package']);
    assert.deepEqual(errs({ skill: { name: 'demo-skill', path: 'C:/x.md' } }),
      ['skill.path: a relative .md path inside the package']);
    assert.deepEqual(errs({ adapt: 'auto' }), ['adapt: must be none or dispatch']);
    assert.deepEqual(errs({ extra: 1 }), ['extra: unknown field']);
  });

  it('a secret value in secrets is refused', () => {
    const list = errs({ secrets: ['sk-abcdefghijklmnop1234'] });
    assert.ok(list.includes('secrets[0]: declare secret NAMES, never values'));
    assert.ok(list.includes('secret-value-detected: the text contains a secret-shaped value'));
  });

  it('a secret shape anywhere in the text is refused', () => {
    const list = errs({ tos_review: `review pending for ghp_${'a'.repeat(20)} done` });
    assert.ok(list.includes('secret-value-detected: the text contains a secret-shaped value'));
  });

  it('a 40-hex ref containing nine digits passes the operator-path scan', () => {
    assert.deepEqual(entryErrors(entryText({ ref: HEX_WITH_NINE_DIGITS }), 'public'), []);
  });

  it('public rules refuse private visibility, high tiers, pending reviews and non-https repos', () => {
    assert.ok(entryErrors(entryText({ manifestOverrides: { visibility: 'private' } }), 'public')
      .includes('visibility: a public catalog entry must be public'));
    assert.ok(entryErrors(entryText({ manifestOverrides: { placement_tier: 3 } }), 'public')
      .includes('placement_tier: public entries need tier 1 or 2'));
    assert.ok(entryErrors(entryText({ manifestOverrides: { tos_review: 'pending review of terms' } }), 'public')
      .includes('tos_review: public entries need a completed terms-of-service review'));
    assert.ok(entryErrors(entryText({ repo: 'file:///x' }), 'public')
      .includes('repo: public entries need an https URL without credentials'));
    assert.ok(entryErrors(entryText({ repo: 'https://user@example.com/demo' }), 'public')
      .includes('repo: public entries need an https URL without credentials'));
    assert.ok(entryErrors(entryText({ body: 'Built for Acme Corp employees.' }), 'public', { operatorPatterns: [/Acme Corp/i] })
      .some((e) => e.startsWith('operator-identifier: ')));
  });

  it('overlay accepts a ${PA_HOME} repo and resolveRepoUrl interpolates it', () => {
    assert.deepEqual(entryErrors(entryText({ repo: '${PA_HOME}/demo.git' }), 'overlay'), []);
    // Separator-normalized compare: the fixture feeds a Windows-style backslash
    // separator to prove a backslash home doesn't break the interpolation, but
    // path.resolve on POSIX keeps a literal backslash as a filename character
    // (CI failure 2026-10-05: '/tmp/x\\demo.git' !== '/tmp/x/demo.git'). The
    // teeth are unchanged — the ${PA_HOME} interpolation itself is what's
    // asserted, on both sides.
    const norm = (p: string) => resolve(p).replace(/\\/g, '/');
    const url = resolveRepoUrl('${PA_HOME}/demo.git');
    assert.equal(norm(url), norm(join(tempHome, 'demo.git')));
    // Backslashes in the interpolated home are tolerated.
    assert.equal(norm(resolveRepoUrl('${PA_HOME}\\demo.git')), norm(join(tempHome, 'demo.git')));
    // `~/` expands to the OS user home — the same mechanism production uses
    // (os.homedir()), not the HOME env var, which CI runners don't always set.
    assert.equal(norm(resolveRepoUrl('~/demo.git')), norm(join(homedir(), 'demo.git')));
  });

  it('overlay refuses ext:: and a leading dash', () => {
    assert.ok(entryErrors(entryText({ repo: 'ext::sh -c Evil' }), 'overlay')
      .includes('repo: must be an https, ssh or file URL or a local path'));
    assert.ok(entryErrors(entryText({ repo: '-evil-flag' }), 'overlay')
      .includes('repo: must be an https, ssh or file URL or a local path'));
  });

  it('readCatalog merges, replaces, skips READMEs and reports invalid files', async () => {
    const catalogDirPath = await mkdtemp(join(tmpdir(), 'pa-cat-'));
    const overlayDirPath = await mkdtemp(join(tmpdir(), 'pa-ovl-'));
    try {
      // public demo + a README that must be skipped
      await writeFile(join(catalogDirPath, 'README.md'), '# catalog\n', 'utf8');
      await writeEntryFile(catalogDirPath, entryText({}), 'demo');
      // overlay-only entry
      await writeEntryFile(overlayDirPath, entryText({ manifestOverrides: { name: 'solo' }, repo: '~/solo.git' }), 'solo');

      let res = await readCatalog({ catalogDir: catalogDirPath, overlayDir: overlayDirPath, operatorPatterns: [] });
      assert.deepEqual(res.problems, []);
      assert.deepEqual(res.entries.map((e) => [e.name, e.origin]), [['demo', 'public'], ['solo', 'overlay']]);

      // same-name overlay replaces the public entry, reported non-fatal
      await writeEntryFile(overlayDirPath, entryText({ repo: '~/demo.git' }), 'demo');
      res = await readCatalog({ catalogDir: catalogDirPath, overlayDir: overlayDirPath, operatorPatterns: [] });
      const demo = res.entries.find((e) => e.name === 'demo');
      assert.equal(demo?.origin, 'overlay');
      assert.equal(res.problems.length, 1);
      assert.equal(res.problems[0].fatal, false);
      assert.deepEqual(res.problems[0].errors, ['overlay-replaces-public']);
      assert.equal(basename(res.problems[0].file), 'demo.md');

      // an invalid file is reported fatal while the valid ones load
      await writeEntryFile(overlayDirPath, entryText({ manifestOverrides: { name: 'mismatch' } }), 'broken');
      res = await readCatalog({ catalogDir: catalogDirPath, overlayDir: overlayDirPath, operatorPatterns: [] });
      assert.equal(res.entries.length, 2);
      assert.equal(res.problems.length, 2);
      assert.ok(res.problems.some((p) => p.fatal && basename(p.file) === 'broken.md'));

      // missing directories read as empty
      const empty = await readCatalog({
        catalogDir: join(tempHome, 'no-such-catalog'),
        overlayDir: join(tempHome, 'no-such-overlay'),
      });
      assert.deepEqual(empty, { entries: [], problems: [] });
    } finally {
      await rm(catalogDirPath, { recursive: true, force: true });
      await rm(overlayDirPath, { recursive: true, force: true });
    }
  });

  it('catalogDir and overlayDir honor the env knobs', () => {
    const prevCatalog = process.env.PA_INTEGRATIONS_CATALOG_DIR;
    const prevOverlay = process.env.PA_INTEGRATIONS_OVERLAY_DIR;
    try {
      process.env.PA_INTEGRATIONS_CATALOG_DIR = join(tempHome, 'cat');
      process.env.PA_INTEGRATIONS_OVERLAY_DIR = join(tempHome, 'ovl');
      assert.equal(catalogDir(), join(tempHome, 'cat'));
      assert.equal(overlayDir(), join(tempHome, 'ovl'));
      delete process.env.PA_INTEGRATIONS_CATALOG_DIR;
      delete process.env.PA_INTEGRATIONS_OVERLAY_DIR;
      assert.ok(catalogDir().replace(/\\/g, '/').endsWith('pa/integrations/catalog'));
      assert.ok(overlayDir().replace(/\\/g, '/').endsWith('inventory/integrations-private'));
    } finally {
      if (prevCatalog === undefined) delete process.env.PA_INTEGRATIONS_CATALOG_DIR;
      else process.env.PA_INTEGRATIONS_CATALOG_DIR = prevCatalog;
      if (prevOverlay === undefined) delete process.env.PA_INTEGRATIONS_OVERLAY_DIR;
      else process.env.PA_INTEGRATIONS_OVERLAY_DIR = prevOverlay;
    }
  });

  it('manifestDrift names the differing fields in order', () => {
    const parsed = parseManifestYaml(demoManifestYaml());
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const a = parsed.manifest;
    const b: IntegrationManifest = {
      ...a,
      adapt: 'dispatch',
      when_to_use: 'Another completely different use line here.',
      placement_tier: 3,
    };
    assert.deepEqual(manifestDrift(a, b), ['when_to_use', 'placement_tier', 'adapt']);
    assert.deepEqual(manifestDrift(a, a), []);
  });

  it('loadOperatorPatterns returns a usable set (default for readCatalog)', () => {
    // Presence smoke: the default provider is callable and returns an array
    // (real patterns on the operator machine, [] elsewhere).
    assert.ok(Array.isArray(loadOperatorPatterns()));
  });
});

/** Writes pre-rendered entry text under <dir>/<name>.md (writeEntry takes raw
 *  manifest text; here the whole entry text is already composed). */
async function writeEntryFile(dir: string, text: string, name: string): Promise<void> {
  const fs = await import('fs/promises');
  await fs.writeFile(join(dir, `${name}.md`), text, 'utf8');
}
