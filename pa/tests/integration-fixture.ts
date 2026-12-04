/** Test fixture for the integrations layer (phase 5a WP-A). NOT a test file —
 *  run-tests.mjs only runs `*.test.js`. Builds a real local git package
 *  (working tree + bare repo) whose files satisfy the package contract. */
import { execFile } from 'child_process';
import { mkdir, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { parse as parseYaml, stringify as yamlStringify } from 'yaml';

export interface PackageFixture {
  workDir: string;
  bareDir: string;
  sha: string;
  /** Applies file changes (`null` deletes), commits and pushes to the bare repo.
   *  Returns the new sha. */
  commit(files: Record<string, string | null>, message?: string): Promise<string>;
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'user.name=pa-test', '-c', 'user.email=pa-test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
      { cwd, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args.join(' ')} failed: ${String(stderr || err.message).trim()}`));
        else resolve(String(stdout));
      },
    );
  });
}

async function writeFiles(root: string, files: Record<string, string | null>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    if (content === null) {
      await rm(p, { force: true });
      continue;
    }
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, content, 'utf8');
  }
}

export function demoManifestYaml(overrides?: Record<string, unknown>): string {
  const base: Record<string, unknown> = {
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
  const merged = { ...base, ...(overrides ?? {}) };
  // JSON round-trip drops keys explicitly set to undefined at ANY depth, so an
  // override like `{ health: { ..., timeout_s: undefined } }` removes the key.
  const clean = JSON.parse(JSON.stringify(merged)) as Record<string, unknown>;
  return yamlStringify(clean);
}

export function demoPackageFiles(overrides?: { manifest?: string; healthJs?: string; skill?: string }): Record<string, string> {
  const healthJs = overrides?.healthJs ?? 'process.stdout.write(\'ok demo\\n\');\n';
  const skill = overrides?.skill ?? [
    '---',
    'description: Demo skill.',
    'requires: [integration:demo]',
    '---',
    '',
    'Run node ${PA_INTEGRATIONS}/demo/src/tool.js',
    '',
  ].join('\n');
  return {
    'manifest.yaml': overrides?.manifest ?? demoManifestYaml(),
    'INTEGRATION.md': [
      '# Demo integration',
      '',
      '## What it does',
      '',
      'Demos the package contract.',
      '',
      '## Requirements',
      '',
      'None.',
      '',
      '## Adaptation',
      '',
      'Nothing to adapt on this package.',
      '',
      '## Health check',
      '',
      'Runs src/health.js.',
      '',
      '## Data',
      '',
      'No runtime data.',
      '',
      '## Secrets',
      '',
      'None.',
      '',
    ].join('\n'),
    'skill/skill.md': skill,
    'src/health.js': healthJs,
    'src/tool.js': 'module.exports = {};\n',
    'adapter/README.md': '# adapter\n\nWritten only by the adaptation dispatch; never tracked except this file.\n',
    'data/README.md': '# data\n\nRuntime data lives here; never tracked.\n',
    'data/sample.example.json': '{}\n',
    '.gitignore': 'adapter/*\n!adapter/README.md\ndata/*\n!data/README.md\n!data/*.example.*\n',
  };
}

export async function createPackageFixture(root: string, files?: Record<string, string>): Promise<PackageFixture> {
  const workDir = join(root, 'work');
  const bareDir = join(root, 'demo.git');
  await mkdir(workDir, { recursive: true });
  await writeFiles(workDir, { ...demoPackageFiles(), ...(files ?? {}) });
  await git(workDir, ['init', '-q', '-b', 'main']);
  await git(workDir, ['add', '-A']);
  await git(workDir, ['commit', '-q', '-m', 'demo package']);
  await git(workDir, ['init', '-q', '--bare', bareDir]);
  await git(workDir, ['push', '-q', bareDir, 'main:main']);
  const sha = (await git(workDir, ['rev-parse', 'main'])).trim();
  return {
    workDir,
    bareDir,
    sha,
    async commit(changes: Record<string, string | null>, message = 'update'): Promise<string> {
      await writeFiles(workDir, changes);
      await git(workDir, ['add', '-A']);
      await git(workDir, ['commit', '-q', '-m', message]);
      await git(workDir, ['push', '-q', bareDir, 'main:main']);
      return (await git(workDir, ['rev-parse', 'main'])).trim();
    },
  };
}

/** Writes `<dir>/<name>.md` — the manifest mapping fenced as frontmatter, plus
 *  `repo` (JSON-quoted so `:`/spaces stay YAML-safe), `ref` and the body.
 *  Returns the entry file path. */
export async function writeEntry(
  dir: string, manifestYaml: string, repo: string, ref: string, body?: string,
): Promise<string> {
  const meta = (parseYaml(manifestYaml) ?? {}) as Record<string, unknown>;
  const name = String(meta.name);
  const text = [
    '---',
    manifestYaml.trimEnd(),
    `repo: ${JSON.stringify(repo)}`,
    `ref: ${ref}`,
    '---',
    '',
    body ?? 'Demo integration provided by the test fixture.',
    '',
  ].join('\n');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${name}.md`);
  await writeFile(file, text, 'utf8');
  return file;
}
