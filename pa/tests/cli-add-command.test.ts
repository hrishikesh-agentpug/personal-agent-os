import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { runCliAddCommand, runCliRemoveCommand, _resetCliAddForTest, type CliAddDeps } from '../src/commands/cli-add.js';
import { readFleetManifests, readParityTargets, answersTemplateYaml } from '../src/lib/cli-fleet.js';
import { readFile, appendFile, unlink, mkdir } from 'node:fs/promises';
import { writeFileAtomic } from '../src/lib/atomic-write.js';

const ORIGINAL_ENV = { ...process.env };

interface Harness {
  home: string;
  binDir: string;
  docsDir: string;
  exitCodes: number[];
  printed: string[];
  errors: string[];
  hookCalls: Array<{ name: string; entries: string[] }>;
  deps: CliAddDeps;
}

/** Build a temp world: PA_HOME with a minimal config, an env-overridden bin
 *  dir and docs dir, injected print/exit/probe/hooks/paCli. The deps object is
 *  passed to every command call explicitly; file IO rides the REAL fs so the
 *  artifacts are asserted on disk. */
function makeHarness(configText: string): Harness {
  const home = mkdtempSync(join(tmpdir(), 'pa-cli-add-home-'));
  const binDir = mkdtempSync(join(tmpdir(), 'pa-cli-add-bin-'));
  const docsDir = mkdtempSync(join(tmpdir(), 'pa-cli-add-docs-'));
  writeFileSync(join(home, 'config.yaml'), configText, 'utf8');
  writeFileSync(join(docsDir, 'WORKERS_GUIDE.md'), '# Worker guide\n', 'utf8');
  writeFileSync(join(docsDir, 'DEBUGGING.md'), '# Debugging\n', 'utf8');
  const h: Harness = { home, binDir, docsDir, exitCodes: [], printed: [], errors: [], hookCalls: [], deps: undefined as unknown as CliAddDeps };
  h.deps = {
    exit: (code) => { h.exitCodes.push(code); },
    print: (line) => { h.printed.push(line); },
    error: (line) => { h.errors.push(line); },
    home: () => home,
    readText: (path) => readFile(path, 'utf8').catch(() => null),
    writeText: writeFileAtomic,
    appendText: (path, text) => appendFile(path, text, 'utf8'),
    ensureDir: async (path) => { await mkdir(path, { recursive: true }); },
    unlinkQuiet: (path) => unlink(path).catch(() => {}),
    execCapture: async () => ({ ok: true, stdout: 'mcp ok', stderr: '' }),
    probe: async (m) => ({ binary: m.binary, found: true, path: `C:/temp/${m.binary}.cmd`, version: `${m.binary} 1.0.0`, versionOk: true }),
    applyHooks: async (name, entries) => {
      h.hookCalls.push({ name, entries: entries.map((e) => e.key) });
      return { added: entries.map((e) => e.key), error: null };
    },
    restoreHooks: async () => 3,
    paCli: async () => ({ ok: true, stdout: '{"workers":[{"name":"fixture","available":true}]}' }),
  };
  process.env['PA_CLI_FLEET_BIN_DIR'] = binDir;
  process.env['PA_CLI_FLEET_DOCS_DIR'] = docsDir;
  return h;
}

function cleanup(h: Harness): void {
  _resetCliAddForTest();
  for (const dir of [h.home, h.binDir, h.docsDir]) rmSync(dir, { recursive: true, force: true });
  for (const k of ['PA_CLI_FLEET_BIN_DIR', 'PA_CLI_FLEET_DOCS_DIR']) delete process.env[k];
  for (const k of Object.keys(process.env)) {
    if (!ORIGINAL_ENV.hasOwnProperty(k)) delete process.env[k];
  }
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) process.env[k] = v;
}

const CONFIG = [
  'workers:',
  '  - name: alpha',
  '    command: alpha',
  '    priority: 1',
  'model_router:',
  '  table:',
  '    - worker: alpha',
  '      max_tier: standard',
  '      max_score: 3',
  '',
].join('\n');

const ANSWERS = answersTemplateYaml('fixture');

beforeEach(() => {
  for (const k of ['PA_HOME']) delete process.env[k];
});

afterEach(() => { /* cleanup happens per-test via try/finally */ });

describe('pa cli add', () => {
  it('without --answers writes the template and exits 2 (THE one prompt)', async () => {
    const h = makeHarness(CONFIG);
    try {
      await runCliAddCommand(['fixture'], h.deps);
      assert.deepEqual(h.exitCodes, [2]);
      const template = join(h.home, 'cli-fleet', 'fixture.answers.yaml');
      assert(existsSync(template));
      assert(h.printed.some((l) => l.includes(template)));
      // Nothing else was generated.
      assert(!existsSync(join(h.home, 'cli-fleet', 'fixture.json')));
      assert.equal(readFileSync(join(h.home, 'config.yaml'), 'utf8'), CONFIG);
    } finally {
      cleanup(h);
    }
  });

  it('--answers runs the full generation pipeline against a temp world', async () => {
    const h = makeHarness(CONFIG);
    try {
      const answersFile = join(h.home, 'fixture.answers.yaml');
      writeFileSync(answersFile, ANSWERS, 'utf8');
      await runCliAddCommand(['fixture', '--answers', answersFile], h.deps);
      assert.deepEqual(h.exitCodes, [0]);

      // Manifest written.
      const manifests = await readFleetManifests(h.home);
      assert.deepEqual(manifests.map((m) => m.name), ['fixture']);

      // (a) workers block + router rows in the temp config.
      const config = parse(readFileSync(join(h.home, 'config.yaml'), 'utf8')) as {
        workers: Array<{ name: string }>;
        model_router: { table: Array<{ worker: string }>; effort_projection: Record<string, unknown> };
      };
      assert(config.workers.some((w) => w.name === 'fixture'));
      assert(config.model_router.table.some((r) => r.worker === 'fixture'));
      assert(config.model_router.effort_projection['fixture']);

      // (b) sync wrapper.
      assert(existsSync(join(h.binDir, 'fixture-sync.cmd')));

      // (c) parity target.
      const parity = await readParityTargets(h.home);
      assert(parity.some((r) => r.name === 'fixture' && r.notes_heading === '## Fixture Notes'));

      // (d) hooks applied additively with the three entries.
      assert.deepEqual(h.hookCalls, [{ name: 'fixture', entries: ['hooks.SessionStart', 'hooks.PreToolUse', 'hooks.Stop'] }]);

      // (f) doc rows appended, idempotent-shaped.
      const guide = readFileSync(join(h.docsDir, 'WORKERS_GUIDE.md'), 'utf8');
      assert(guide.includes('**fixture**'));
      const debugging = readFileSync(join(h.docsDir, 'DEBUGGING.md'), 'utf8');
      assert(debugging.includes('**fixture**'));

      // Paste-lines + the manual-step instruction are printed.
      assert(h.printed.some((l) => l.includes('AGENTS.md bullet')));
      assert(h.printed.some((l) => l.includes('pa bus registry')));
    } finally {
      cleanup(h);
    }
  });

  it('refuses a duplicate worker (splice error, exit 1), never merges', async () => {
    const h = makeHarness(CONFIG);
    try {
      const answersFile = join(h.home, 'fixture.answers.yaml');
      writeFileSync(answersFile, ANSWERS.replace('name: fixture', 'name: alpha'), 'utf8');
      await runCliAddCommand(['alpha', '--answers', answersFile], h.deps);
      assert.deepEqual(h.exitCodes, [1]);
      assert(h.errors.some((l) => l.includes('already exists')));
    } finally {
      cleanup(h);
    }
  });

  it('rejects an off-schema answers file without generating anything', async () => {
    const h = makeHarness(CONFIG);
    try {
      const answersFile = join(h.home, 'bad.answers.yaml');
      writeFileSync(answersFile, 'name: fixture\nbogus_key: 1\n', 'utf8');
      await runCliAddCommand(['fixture', '--answers', answersFile], h.deps);
      assert.deepEqual(h.exitCodes, [1]);
      assert(h.errors.join('\n').includes('bogus_key'));
      assert.equal(readFileSync(join(h.home, 'config.yaml'), 'utf8'), CONFIG);
    } finally {
      cleanup(h);
    }
  });

  it('--probe-only prints findings and exits 0 without touching anything', async () => {
    const h = makeHarness(CONFIG);
    try {
      await runCliAddCommand(['fixture', '--probe-only'], h.deps);
      assert.deepEqual(h.exitCodes, [0]);
      assert(h.printed.some((l) => l.includes('found     yes')));
      assert.equal(readFileSync(join(h.home, 'config.yaml'), 'utf8'), CONFIG);
    } finally {
      cleanup(h);
    }
  });
});

describe('pa cli remove', () => {
  it('reverses the config splice, restores hooks, deletes manifest + wrapper', async () => {
    const h = makeHarness(CONFIG);
    try {
      const answersFile = join(h.home, 'fixture.answers.yaml');
      writeFileSync(answersFile, ANSWERS, 'utf8');
      await runCliAddCommand(['fixture', '--answers', answersFile], h.deps);
      assert.deepEqual(h.exitCodes, [0]);

      h.exitCodes.length = 0;
      await runCliRemoveCommand(['fixture'], h.deps);
      assert.deepEqual(h.exitCodes, [0]);

      const config = parse(readFileSync(join(h.home, 'config.yaml'), 'utf8')) as { workers: Array<{ name: string }> };
      assert(!config.workers.some((w) => w.name === 'fixture'));
      assert(!existsSync(join(h.home, 'cli-fleet', 'fixture.json')));
      assert(!existsSync(join(h.binDir, 'fixture-sync.cmd')));
      assert(h.printed.some((l) => l.includes('restored')));
    } finally {
      cleanup(h);
    }
  });

  it('fails with a clear error when there is no manifest', async () => {
    const h = makeHarness(CONFIG);
    try {
      await runCliRemoveCommand(['ghost'], h.deps);
      assert.deepEqual(h.exitCodes, [1]);
      assert(h.errors.some((l) => l.includes('no cli-fleet manifest')));
    } finally {
      cleanup(h);
    }
  });
});
