import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  validateManifest, answersTemplateYaml, spliceWorkersBlock, spliceRouterRows,
  removeWorkersBlock, existingWorkerNames, workersBlockYaml, readFleetManifests,
  writeManifest, readParityTargets, appendParityTarget, notesHeadingFor,
  probeBinary, hookEntries, docsRowPresent, syncWrapperContent,
  type CliFleetManifest,
} from '../src/lib/cli-fleet.js';

const ORIGINAL_ENV = { ...process.env };

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeManifest(overrides: Partial<CliFleetManifest> = {}): CliFleetManifest {
  return {
    name: 'fixture',
    binary: 'fixture',
    version_probe: 'fixture --version',
    input_mode: 'arg',
    output_format: 'plain-text',
    stream_dialect: null,
    env_marker: '',
    host_images: ['fixture', 'fixture.exe'],
    hook_events: { tool: 'PreToolUse', stop: 'Stop', payload_shape: 'claude' },
    mcp: null,
    rate_limit_patterns: ['429', 'rate limit'],
    auth_patterns: [],
    reset_parser: null,
    state_dir: '~/.fixture',
    state_pattern: '*',
    tunables: { model: { args: ['--model', '{value}'] }, effort: null },
    agents_md: '~/.fixture/AGENTS.md',
    router: true,
    priority: 10,
    manual_only: false,
    quota: null,
    delivery: { arm: 'drain-only', listener_flag: null, pipe_family: false },
    ...overrides,
  };
}

const FIXTURE_CONFIG = [
  'workers:',
  '  # === alpha ===',
  '  - name: alpha',
  '    command: alpha',
  '    args: []',
  '    priority: 1',
  'model_router:',
  '  sticky: false',
  '  table:',
  '    - worker: alpha',
  '      max_tier: standard',
  '      max_score: 3',
  '  effort_projection:',
  '    alpha:',
  '      tunable: none',
  'channels:',
  '  telegram:',
  '    enabled: no',
  '',
].join('\n');

beforeEach(() => {
  for (const k of ['PA_HOME', 'PA_CLI_FLEET_BIN_DIR', 'PA_CLI_FLEET_DOCS_DIR', 'PA_CLI_FLEET_HOOKS_DIR']) delete process.env[k];
});

afterEach(() => {
  for (const k of Object.keys(process.env)) {
    if (!ORIGINAL_ENV.hasOwnProperty(k)) delete process.env[k];
  }
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) process.env[k] = v;
});

describe('validateManifest', () => {
  it('accepts a fully valid manifest', () => {
    const m = validateManifest(makeManifest());
    assert.equal(m.name, 'fixture');
    assert.equal(m.delivery.arm, 'drain-only');
  });

  it('refuses unknown top-level keys and names every problem at once', () => {
    assert.throws(
      () => validateManifest({ ...makeManifest(), bogus: 1, also_bogus: 2 }),
      (err: Error) => err.message.includes('bogus') && err.message.includes('also_bogus'),
    );
  });

  it('enforces the input/output enums and stream_dialect', () => {
    assert.throws(() => validateManifest(makeManifest({ input_mode: 'carrier-pigeon' as never })), /input_mode/);
    assert.throws(() => validateManifest(makeManifest({ output_format: 'morse' as never })), /output_format/);
    assert.throws(() => validateManifest(makeManifest({ stream_dialect: 'wat' as never })), /stream_dialect/);
    assert.equal(validateManifest(makeManifest({ stream_dialect: 'agy' })).stream_dialect, 'agy');
  });

  it('validates the §S6 delivery block (arm enum, pipe_family boolean)', () => {
    assert.throws(() => validateManifest(makeManifest({ delivery: { arm: 'smoke-signal' as never, listener_flag: null, pipe_family: false } })), /delivery\.arm/);
    assert.throws(() => validateManifest(makeManifest({ delivery: { arm: 'drain-only', listener_flag: null, pipe_family: 'no' as never } })), /pipe_family/);
    for (const arm of ['http-post', 'claude-pipe', 'hook-event', 'drain-only'] as const) {
      validateManifest(makeManifest({ delivery: { arm, listener_flag: null, pipe_family: false } }));
    }
  });
});

describe('answersTemplateYaml', () => {
  it('renders a template that parses and validates back clean', () => {
    const m = validateManifest(parse(answersTemplateYaml('fixture')));
    assert.equal(m.name, 'fixture');
    assert.equal(m.delivery.arm, 'drain-only');
  });
});

describe('spliceWorkersBlock', () => {
  it('adds the row additively, preserving every existing byte', () => {
    const out = spliceWorkersBlock(FIXTURE_CONFIG, makeManifest());
    assert(existingWorkerNames(out).includes('fixture'));
    assert(existingWorkerNames(out).includes('alpha'));
    // The original text survives verbatim except for the inserted block.
    const inserted = out.replace(FIXTURE_CONFIG, '');
    assert(inserted.length > 0);
    assert(out.includes('  # === alpha ==='));
    // Round trip: removing the added row restores the original bytes exactly.
    assert.equal(removeWorkersBlock(out, 'fixture'), FIXTURE_CONFIG);
  });

  it('refuses a duplicate name and never merges', () => {
    assert.throws(() => spliceWorkersBlock(FIXTURE_CONFIG, makeManifest({ name: 'alpha' })), /already exists/);
  });

  it('adds a second new worker beside the first (idempotent additive behavior)', () => {
    const once = spliceWorkersBlock(FIXTURE_CONFIG, makeManifest());
    const twice = spliceWorkersBlock(once, makeManifest({ name: 'second' }));
    assert.deepEqual(existingWorkerNames(twice), ['alpha', 'fixture', 'second']);
  });

  it('renders the config.example.yaml row shape with the manifest fields', () => {
    const block = workersBlockYaml(makeManifest({ manual_only: true, stream_dialect: 'kilo' }));
    assert(block.includes('- name: fixture'));
    assert(block.includes('command: fixture'));
    assert(block.includes('input_mode: arg'));
    assert(block.includes('output_format: plain-text'));
    assert(block.includes('stream_dialect: kilo'));
    assert(block.includes('check: fixture --version'));
    assert(block.includes('manual_only: true'));
    assert(block.includes('"--model", "{value}"'));
  });

  it('creates the workers block when the config has none (DeltaOp path)', () => {
    const bare = 'model_router:\n  sticky: false\n';
    const out = spliceWorkersBlock(bare, makeManifest());
    assert.deepEqual(existingWorkerNames(out), ['fixture']);
    assert(out.includes('model_router:'));
  });
});

describe('spliceRouterRows', () => {
  it('appends a table row inside the table seq and an effort_projection row', () => {
    const withWorker = spliceWorkersBlock(FIXTURE_CONFIG, makeManifest());
    const out = spliceRouterRows(withWorker, makeManifest());
    const parsed = parse(out) as { model_router: { table: Array<{ worker: string }>; effort_projection: Record<string, { tunable: string }> } };
    const fixtureRows = parsed.model_router.table.filter((r) => r.worker === 'fixture');
    assert.equal(fixtureRows.length, 2);
    assert.deepEqual(parsed.model_router.effort_projection['fixture'], { tunable: 'none' });
    // The alpha rows are untouched.
    assert(parsed.model_router.table.some((r) => r.worker === 'alpha'));
    assert.deepEqual(parsed.model_router.effort_projection['alpha'], { tunable: 'none' });
  });

  it('is a no-op for a router:false manifest', () => {
    const out = spliceRouterRows(FIXTURE_CONFIG, makeManifest({ router: false }));
    assert.equal(out, FIXTURE_CONFIG);
  });

  it('creates table + effort_projection when model_router is absent', () => {
    const out = spliceRouterRows(FIXTURE_CONFIG, makeManifest());
    assert(out.includes('max_tier: quick_lookup'));
    const parsed = parse(out) as { model_router: { effort_projection: Record<string, unknown> } };
    assert(parsed.model_router.effort_projection['fixture']);
  });

  it('projects an effort map when the manifest carries one', () => {
    const out = spliceRouterRows(FIXTURE_CONFIG, makeManifest({
      tunables: { model: { args: ['--model', '{value}'] }, effort: { map: { '3': 'medium' } } },
    }));
    const parsed = parse(out) as { model_router: { effort_projection: Record<string, { tunable: string; map: Record<string, string> }> } };
    assert.equal(parsed.model_router.effort_projection['fixture'].tunable, 'effort');
    assert.equal(parsed.model_router.effort_projection['fixture'].map['3'], 'medium');
  });
});

describe('removeWorkersBlock', () => {
  it('cuts the row (and its banner) and leaves the rest byte-identical', () => {
    const added = spliceWorkersBlock(FIXTURE_CONFIG, makeManifest());
    const out = removeWorkersBlock(added, 'fixture');
    assert.equal(out, FIXTURE_CONFIG);
  });

  it('throws when the worker is absent', () => {
    assert.throws(() => removeWorkersBlock(FIXTURE_CONFIG, 'fixture'), /not found/);
  });

  it('removes a worker when others remain', () => {
    const out = removeWorkersBlock(FIXTURE_CONFIG, 'alpha');
    assert.deepEqual(existingWorkerNames(out), []);
    const parsed = parse(out) as { model_router: { sticky: boolean } };
    assert.equal(parsed.model_router.sticky, false);
  });
});

describe('manifest store', () => {
  it('readFleetManifests tolerates a missing dir, corrupt files and off-schema rows', async () => {
    const home = makeTempDir('pa-fleet-missing-');
    try {
      assert.deepEqual(await readFleetManifests(home), []);
      const { writeFile } = await import('fs/promises');
      await writeManifest(makeManifest(), home);
      await writeFile(join(home, 'cli-fleet', 'broken.json'), '{not json', 'utf8');
      await writeFile(join(home, 'cli-fleet', 'bogus.json'), JSON.stringify({ name: 'bogus' }), 'utf8');
      const read = await readFleetManifests(home);
      assert.deepEqual(read.map((m) => m.name), ['fixture']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('parity targets', () => {
  it('appends deduped by name and reads tolerantly', async () => {
    const home = makeTempDir('pa-fleet-parity-');
    try {
      assert.deepEqual(await readParityTargets(home), []);
      await appendParityTarget({ name: 'fixture', agents_md: '~/.fixture/AGENTS.md', notes_heading: notesHeadingFor('fixture') }, home);
      await appendParityTarget({ name: 'fixture', agents_md: 'x', notes_heading: 'y' }, home);
      const rows = await readParityTargets(home);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].notes_heading, '## Fixture Notes');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('hookEntries', () => {
  it('stamps PA_WORKER/PA_HOOK_EVENT and keys off the manifest event names', () => {
    const entries = hookEntries(makeManifest({ hook_events: { tool: 'AfterTool', stop: 'AgentDone', payload_shape: 'claude' } }));
    assert.deepEqual(entries.map((e) => e.key), ['hooks.SessionStart', 'hooks.AfterTool', 'hooks.AgentDone']);
    const all = JSON.stringify(entries);
    assert(all.includes('PA_WORKER=fixture'));
    assert(all.includes('PA_HOOK_EVENT=AfterTool'));
    assert(all.includes('bus-session-start.py'));
    assert(all.includes('bus-inject-claude.py'));
  });

  it('routes every command through the pa-hook.sh launcher: no bare python anywhere', () => {
    const entries = hookEntries(makeManifest({ hook_events: { tool: 'AfterTool', stop: 'AgentDone', payload_shape: 'claude' } }));
    const cmds = entries.map((e) => (e.value as Array<{ hooks: Array<{ command: string }> }>)[0].hooks[0].command);
    assert.equal(cmds.length, 3);
    const want: Array<[string, string]> = [
      ['bus-session-start.py', 'SessionStart'], ['bus-inject-claude.py', 'AfterTool'], ['bus-inject-claude.py', 'AgentDone'],
    ];
    cmds.forEach((cmd, i) => {
      assert(cmd.includes(`sh "$HOME/.claude/hooks/pa-hook.sh" ${want[i][0]} ${want[i][1]}`), cmd);
      assert(!/python/i.test(cmd), `no python in ${cmd}`);
      assert(!cmd.includes('PYTHON'), cmd);
    });
  });
});

describe('delivery.wake', () => {
  it('is optional and validated only when present', () => {
    const base = { arm: 'drain-only' as const, listener_flag: null, pipe_family: false };
    validateManifest(makeManifest({ delivery: base }));
    for (const wake of ['hook-rewake', 'inject', 'none']) {
      validateManifest(makeManifest({ delivery: { ...base, wake } as never }));
    }
    assert.throws(() => validateManifest(makeManifest({ delivery: { ...base, wake: 'shout' } as never })), /delivery\.wake/);
    assert.throws(() => validateManifest(makeManifest({ delivery: { ...base, wake: 3 } as never })), /delivery\.wake/);
  });
});

describe('docsRowPresent + sync wrapper', () => {
  it('guards idempotent doc rows', () => {
    const row = '- **fixture** — onboarded by `pa cli add`.';
    assert(docsRowPresent(`intro\n\n${row}\n`, 'fixture'));
    assert(!docsRowPresent('nothing here\n', 'fixture'));
    assert(!docsRowPresent('- **fixture2** — different worker.\n', 'fixture'));
  });

  it('renders a wrapper calling sync_cli_parity --apply <name>', () => {
    const content = syncWrapperContent('fixture', 'python', 'D:/x/sync_cli_parity.py');
    assert(content.includes('--apply fixture'));
    assert(content.includes('D:/x/sync_cli_parity.py'));
  });
});

describe('probeBinary', () => {
  it('finds a fixture CLI prepended to PATH and reads its version (win32)', { skip: process.platform !== 'win32' }, async () => {
    const dir = makeTempDir('pa-fleet-probe-');
    const savedPath = process.env.PATH;
    try {
      writeFileSync(join(dir, 'fixture.cmd'), '@echo off\r\necho fixture 1.2.3\r\n', 'utf8');
      process.env.PATH = `${dir};${savedPath ?? ''}`;
      const findings = await probeBinary({ binary: 'fixture', version_probe: 'fixture --version' });
      assert.equal(findings.found, true);
      assert.equal(findings.versionOk, true);
      assert(findings.version.includes('fixture 1.2.3'));
      assert(findings.path && findings.path.toLowerCase().includes('fixture.cmd'));
    } finally {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports found:false without throwing for a missing binary', async () => {
    const findings = await probeBinary({ binary: 'definitely-not-a-real-cli-xyz', version_probe: 'definitely-not-a-real-cli-xyz --version' });
    assert.equal(findings.found, false);
    assert.equal(findings.versionOk, false);
  });
});
