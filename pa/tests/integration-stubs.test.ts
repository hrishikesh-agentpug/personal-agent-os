// Operational switch kept on purpose (operator 2026-12-01): PA_INTEGRATION_STUBS. Only rollout safety switches are retired.
import './test-env-guard.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { basename, dirname, join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { demoManifestYaml, writeEntry } from './integration-fixture.js';
import {
  claudeSkillsDir,
  renderStub,
  stubDescription,
  summarizeSync,
  syncStubs,
} from '../src/lib/integrations/stubs.js';
import {
  ENV_CATALOG_DIR,
  ENV_OVERLAY_DIR,
  ENV_CLAUDE_SKILLS_DIR,
  ENV_STUBS,
} from '../src/lib/integrations/names.js';
import {
  mutateInstalled,
  readInstalled,
  type InstalledIntegration,
} from '../src/lib/integrations/store.js';
import { readCatalog, type CatalogEntry } from '../src/lib/integrations/catalog.js';
import { parseFrontmatter } from '../src/skills.js';
import { walkUpToRepoRoot } from '../src/lib/git-root.js';

const REF40 = 'a'.repeat(40);
const tempRoots: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of tempRoots) await rm(d, { recursive: true, force: true });
});

function track(dir: string): string {
  tempRoots.push(dir);
  return dir;
}

interface Rig {
  paHome: string;
  catalog: string;
  skills: string;
}

async function rig(): Promise<Rig> {
  const paHome = await createTempPaHome();
  track(paHome);
  const catalog = track(await mkdtemp(join(tmpdir(), 'stubs-cat-')));
  const skills = track(await mkdtemp(join(tmpdir(), 'stubs-skl-')));
  await mkdir(join(catalog, 'entries'), { recursive: true });
  savedEnv[ENV_CATALOG_DIR] ??= process.env[ENV_CATALOG_DIR];
  savedEnv[ENV_OVERLAY_DIR] ??= process.env[ENV_OVERLAY_DIR];
  savedEnv[ENV_CLAUDE_SKILLS_DIR] ??= process.env[ENV_CLAUDE_SKILLS_DIR];
  savedEnv[ENV_STUBS] ??= process.env[ENV_STUBS];
  // Entries are written to the OVERLAY: the fixture's file:/// repos are
  // refused in the public catalog (public entries need an https URL).
  process.env[ENV_CATALOG_DIR] = join(catalog, 'public-absent');
  process.env[ENV_OVERLAY_DIR] = join(catalog, 'entries');
  process.env[ENV_CLAUDE_SKILLS_DIR] = skills;
  delete process.env[ENV_STUBS];
  return { paHome, catalog, skills };
}

function stubPath(skills: string, name: string): string {
  return join(skills, `pa-${name}`, 'SKILL.md');
}

function stubNameOf(p: string): string {
  return basename(dirname(p)).replace(/^pa-/, '');
}

async function addEntry(name: string, opts?: { whenToUse?: string }): Promise<void> {
  const overlay = process.env[ENV_OVERLAY_DIR]!;
  await writeEntry(
    overlay,
    demoManifestYaml({ name, when_to_use: opts?.whenToUse ?? `Install the ${name} demo integration for tests.` }),
    'file:///x',
    REF40,
  );
}

async function entry(name: string): Promise<CatalogEntry> {
  const { entries } = await readCatalog();
  const e = entries.find((x) => x.name === name);
  assert.ok(e, `catalog entry ${name} not found`);
  return e;
}

function installedRecord(name: string, status: 'healthy' | 'degraded'): InstalledIntegration {
  const now = new Date().toISOString();
  return {
    name,
    repo: 'file:///x',
    ref: REF40,
    origin: 'overlay',
    installedAt: now,
    updatedAt: now,
    skill: {
      name: `${name}-skill`,
      path: join(process.env.PA_HOME ?? '', 'skills', `${name}-skill`, 'skill.md'),
      sha256: '0'.repeat(64),
    },
    adapt: { mode: 'none', status: 'skipped', at: now, detail: 'not needed' },
    health: {
      status,
      checkedAt: now,
      detail: status === 'healthy' ? 'ok' : 'exit 1: bad',
      consecutiveFailures: status === 'healthy' ? 0 : 1,
    },
    warnings: [],
  };
}

async function seedInstalled(name: string, status: 'healthy' | 'degraded'): Promise<void> {
  await mutateInstalled((f) => {
    f.integrations[name] = installedRecord(name, status);
  });
}

describe('integration stubs (pa-<name>)', () => {
  it('syncStubs writes pa-<name>/SKILL.md with the exact installable content and registers it', async () => {
    const { skills } = await rig();
    await addEntry('demo');
    const e = await entry('demo');
    const result = await syncStubs();
    assert.equal(result.disabled, false);
    assert.deepEqual(result.written, [stubPath(skills, 'demo')]);
    const text = await readFile(stubPath(skills, 'demo'), 'utf8');
    assert.equal(
      text,
      [
        '---',
        `name: pa-demo`,
        `description: ${JSON.stringify(stubDescription(e))}`,
        '---',
        '<!-- pa-integration-stub: demo -->',
        '',
        '# pa-demo',
        '',
        'Not installed on this machine — install it with `pa integration add demo`.',
        '',
        '- Details: `pa integration show demo`',
        '- Full instructions (once installed): `pa integration show demo --skill`',
        '',
        'Generated by `pa integration sync`; edits here are overwritten.',
        '',
      ].join('\n'),
    );
    const { list } = await import('../src/lib/coexistence.js');
    const rows = await list();
    assert.equal(rows.filter((r) => r.mode === 'created-file' && r.surface === stubPath(skills, 'demo')).length, 1);
  });

  it('installed and degraded render the same state-neutral status line', async () => {
    const { skills } = await rig();
    await addEntry('demo');
    await seedInstalled('demo', 'healthy');
    const e = await entry('demo');
    await syncStubs();
    let text = await readFile(stubPath(skills, 'demo'), 'utf8');
    assert.equal(text, renderStub(e, 'installed'));
    assert.ok(text.includes('Installed on this machine. Live health: `pa integration check demo`.'));
    assert.ok(!text.includes('unhealthy'));
    await mutateInstalled((f) => {
      f.integrations.demo.health.status = 'degraded';
    });
    await syncStubs();
    text = await readFile(stubPath(skills, 'demo'), 'utf8');
    assert.equal(text, renderStub(e, 'installed'));
    assert.ok(text.includes('Installed on this machine. Live health: `pa integration check demo`.'));
    assert.ok(!text.includes('unhealthy'));
  });

  it('a second sync writes nothing; a state flip writes nothing and stays byte-identical', async () => {
    const { skills } = await rig();
    await addEntry('demo');
    await seedInstalled('demo', 'healthy');
    await syncStubs();
    const second = await syncStubs();
    assert.deepEqual(second.written, []);
    assert.deepEqual(second.removed, []);
    const { list } = await import('../src/lib/coexistence.js');
    const before = (await list()).length;
    const beforeBytes = await readFile(stubPath(skills, 'demo'), 'utf8');
    await mutateInstalled((f) => {
      f.integrations.demo.health.status = 'degraded';
    });
    const third = await syncStubs();
    assert.deepEqual(third.written, []);
    assert.equal((await list()).length, before);
    const afterBytes = await readFile(stubPath(skills, 'demo'), 'utf8');
    assert.equal(afterBytes, beforeBytes);
  });

  it('a stub whose entry left the catalog is removed; a pa-foo dir without the marker is untouched', async () => {
    const { catalog, skills } = await rig();
    const entryFile = await writeEntry(
      join(catalog, 'entries'),
      demoManifestYaml({ name: 'demo' }),
      'file:///x',
      REF40,
    );
    await syncStubs();
    assert.equal(existsSync(stubPath(skills, 'demo')), true);
    // A marker-less pa-foo dir sitting beside it is a user's own skill.
    const foo = join(skills, 'pa-foo', 'SKILL.md');
    await mkdir(join(skills, 'pa-foo'), { recursive: true });
    await writeFile(foo, '---\nname: pa-foo\ndescription: mine\n---\n', 'utf8');
    await rm(entryFile, { force: true });
    const result = await syncStubs();
    assert.deepEqual(result.removed, [stubPath(skills, 'demo')]);
    assert.equal(existsSync(stubPath(skills, 'demo')), false);
    assert.equal(existsSync(join(skills, 'pa-demo')), false);
    assert.equal(await readFile(foo, 'utf8'), '---\nname: pa-foo\ndescription: mine\n---\n');
  });

  it('a user file without the marker at a stub path is skipped and its bytes are unchanged', async () => {
    const { skills } = await rig();
    await addEntry('demo');
    const p = stubPath(skills, 'demo');
    await mkdir(join(skills, 'pa-demo'), { recursive: true });
    await writeFile(p, '---\nname: pa-demo\ndescription: a real user skill\n---\nuser bytes\n', 'utf8');
    const result = await syncStubs();
    assert.deepEqual(result.written, []);
    assert.deepEqual(result.skipped, [p]);
    assert.equal(await readFile(p, 'utf8'), '---\nname: pa-demo\ndescription: a real user skill\n---\nuser bytes\n');
  });

  it('the description budget keeps installed entries first and skips the rest past 1500 chars', async () => {
    await rig();
    for (let i = 1; i <= 20; i++) {
      await addEntry(`t${String(i).padStart(2, '0')}`, { whenToUse: 'w'.repeat(100) });
    }
    await addEntry('zz', { whenToUse: 'w'.repeat(100) });
    await seedInstalled('zz', 'healthy');
    const result = await syncStubs();
    const writtenNames = result.written.map(stubNameOf);
    const skippedNames = result.skipped.map(stubNameOf);
    assert.equal(writtenNames.length + skippedNames.length, 21);
    // Installed entries come first: pa-zz must be written even though it sorts last.
    assert.ok(writtenNames.includes('zz'), `zz missing from ${JSON.stringify(writtenNames)}`);
    // The kept set's cumulative description length stays within the budget.
    const { entries } = await readCatalog();
    const byName = new Map(entries.map((e) => [e.name, e]));
    let sum = 0;
    for (const n of writtenNames) sum += stubDescription(byName.get(n)!).length;
    assert.ok(sum <= 1500, `kept set exceeds budget: ${sum}`);
    assert.ok(skippedNames.length > 0);
    // Sync order is installed-first then by name; the kept set is exactly the
    // first `written.length` entries of that order.
    const installed = await readInstalled();
    const order = [...entries].sort(
      (a, b) => Number(!installed.integrations[a.name]) - Number(!installed.integrations[b.name]) || a.name.localeCompare(b.name),
    );
    const keptInOrder = order.slice(0, writtenNames.length).map((e) => e.name).sort();
    assert.deepEqual(writtenNames.slice().sort(), keptInOrder);
  });

  it('PA_INTEGRATION_STUBS=0 writes and removes nothing and reports disabled', async () => {
    const { skills } = await rig();
    await addEntry('demo');
    process.env[ENV_STUBS] = '0';
    const result = await syncStubs();
    assert.equal(result.disabled, true);
    assert.deepEqual(result.written, []);
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.skipped, []);
    assert.equal(existsSync(stubPath(skills, 'demo')), false);
    assert.equal(summarizeSync(result), 'Skill stubs are switched off (PA_INTEGRATION_STUBS=0).');
    // A stale stub on disk survives a disabled sync (touch nothing).
    await mkdir(join(skills, 'pa-stale'), { recursive: true });
    await writeFile(stubPath(skills, 'stale'), '<!-- pa-integration-stub: stale -->\n', 'utf8');
    const second = await syncStubs();
    assert.equal(second.disabled, true);
    assert.equal(existsSync(stubPath(skills, 'stale')), true);
  });

  it('the rendered description is valid YAML', async () => {
    await rig();
    await addEntry('demo');
    const { entries } = await readCatalog();
    const text = renderStub(entries[0], 'installable');
    const { meta } = parseFrontmatter(text);
    assert.equal(typeof meta.description, 'string');
    assert.ok(meta.description.includes(': '));
    assert.equal(meta.description, stubDescription(entries[0]));
    assert.equal(meta.name, 'pa-demo');
    assert.equal(claudeSkillsDir(), process.env[ENV_CLAUDE_SKILLS_DIR]);
  });

  it('claudeSkillsDir defaults to the PROJECT-level <repoRoot>/.claude/skills, never the user home', async () => {
    savedEnv[ENV_CLAUDE_SKILLS_DIR] ??= process.env[ENV_CLAUDE_SKILLS_DIR];
    const prev = process.env[ENV_CLAUDE_SKILLS_DIR];
    delete process.env[ENV_CLAUDE_SKILLS_DIR];
    try {
      // The repo root, derived the same way the module does (walk up from this
      // test's own location until pa/package.json) — NOT the user home.
      const expected = join(walkUpToRepoRoot(process.cwd()), '.claude', 'skills');
      assert.equal(claudeSkillsDir(), expected);
      // Not the user-level shape the 2026-09-26 move retired. A prefix check
      // against homedir() is wrong here: CI runners check the repo out UNDER
      // the home dir (/home/runner/work/<repo>), so a correct project-level
      // path "starts with" home too (CI failure 2026-10-05).
      assert.notEqual(claudeSkillsDir(), join(homedir(), '.claude', 'skills'));
    } finally {
      if (prev === undefined) delete process.env[ENV_CLAUDE_SKILLS_DIR];
      else process.env[ENV_CLAUDE_SKILLS_DIR] = prev;
    }
  });
});
