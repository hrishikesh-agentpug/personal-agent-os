import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'fs/promises';
import { mkdtempSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { createTempPaHome, cleanup } from './helpers.js';
import { initCommand, DEFAULT_CONFIG } from '../src/commands/init.js';
import { assertNoOperatorPaths, generateWorkerConfig } from '../src/lib/provision.js';
import { configPath } from '../src/paths.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('initCommand default config — worker rate_limit_patterns', () => {
  it('codex worker includes "hit your usage limit"', async () => {
    await initCommand();
    const config = parseYaml(await readFile(configPath(), 'utf8'));
    const codex = config.workers.find((w: any) => w.name === 'codex');
    assert.ok(codex, 'codex worker should exist in default config');
    assert.ok(
      codex.rate_limit_patterns.includes('hit your usage limit'),
      `Expected codex patterns to include 'hit your usage limit', got: ${JSON.stringify(codex.rate_limit_patterns)}`
    );
  });
});

// Resolves correctly whether running compiled in pa/dist/tests or source in pa/tests.
const EXAMPLE_CONFIG_PATH = join(__dirname.includes('dist') ? join(__dirname, '..', '..', '..') : join(__dirname, '..', '..'), 'examples', 'config.yaml.example');

/**
 * Structural invariants every scaffolded worker block must satisfy.
 *
 * Why this exists (2026-07-22): the scaffolded `agy` worker shipped for an
 * unknown length of time declaring state_pattern "*.pb" with a comment claiming
 * protobuf transcripts, while agy actually writes SQLite (*.db, WAL mode) — so a
 * fresh `pa init` configured a glob matching zero files. Nothing asserted the
 * scaffold's CONTENTS, only that it parsed. These checks encode what a worker
 * block can and cannot say about itself, so a block that declares a transport or
 * a flag its CLI does not have fails here rather than in production.
 */
function assertWorkerSelfConsistent(worker: any, source: string): void {
  const where = `${source}: worker '${worker.name}'`;
  const args: string[] = worker.args ?? [];
  const argsText = args.join(' ');

  // input_mode / output_format must be values the loader actually understands
  // (WorkerConfig in pa/src/types.ts).
  const inputMode: string = worker.input_mode ?? 'arg';
  assert.ok(
    ['arg', 'stdin-json', 'stdin-text'].includes(inputMode),
    `${where} declares unknown input_mode '${inputMode}'`
  );
  if (worker.output_format !== undefined) {
    assert.ok(
      ['stream-json', 'plain-text'].includes(worker.output_format),
      `${where} declares unknown output_format '${worker.output_format}'`
    );
  }

  // Prompt transport: arg mode substitutes {prompt}/{prompt_file} (worker-exec.ts),
  // stdin modes send the prompt over stdin and must NOT carry the placeholder.
  const hasPlaceholder = args.some((a) => a.includes('{prompt}') || a.includes('{prompt_file}'));
  if (inputMode === 'arg') {
    assert.ok(
      hasPlaceholder,
      `${where} uses input_mode 'arg' but its args contain no {prompt}/{prompt_file} placeholder — the prompt would never reach the CLI`
    );
  } else {
    assert.ok(
      !hasPlaceholder,
      `${where} uses input_mode '${inputMode}' (prompt goes over stdin) but its args still carry a {prompt} placeholder, which is never substituted`
    );
  }

  // A plain-text worker must not claim stream-json anywhere: no JSON-output
  // flags in args, and no stdin-json input mode. This is the check that would
  // have caught a worker declaring flags its CLI does not have.
  if (worker.output_format === 'plain-text') {
    assert.ok(
      !argsText.includes('stream-json'),
      `${where} declares output_format 'plain-text' but passes stream-json in its args: ${JSON.stringify(args)}`
    );
    assert.ok(
      !args.includes('--output-format') && !args.includes('--json'),
      `${where} declares output_format 'plain-text' but requests structured output via ${JSON.stringify(args)}`
    );
    assert.notEqual(
      inputMode,
      'stdin-json',
      `${where} declares output_format 'plain-text' but input_mode 'stdin-json' — a CLI without stream-json output does not accept a stream-json stdin stream either`
    );
  }

  // Conversely: claiming stream-json output means the args must actually ask the
  // CLI for it, otherwise pa parses NDJSON that will never arrive (and silently
  // loses the session id it only reads off stream-json events).
  if (worker.output_format === 'stream-json') {
    assert.ok(
      argsText.includes('stream-json') || args.includes('--json'),
      `${where} declares output_format 'stream-json' but its args never request JSON output: ${JSON.stringify(args)}`
    );
  }

  // stdin-json is the strictest transport: it implies both directions are JSON.
  if (inputMode === 'stdin-json') {
    assert.equal(
      worker.output_format,
      'stream-json',
      `${where} uses input_mode 'stdin-json' but does not declare output_format 'stream-json'`
    );
    assert.ok(
      args.includes('--input-format'),
      `${where} uses input_mode 'stdin-json' but never passes --input-format: ${JSON.stringify(args)}`
    );
  }

  // state_dir / state_pattern travel together, and the pattern must be one that
  // findLatestStateFile (state-monitor.ts) can actually match: it reduces the
  // pattern with pattern.replace('*', '') and does a suffix test, so anything
  // other than a bare filename or a leading-'*' glob silently matches nothing
  // (e.g. 'session-*.jsonl' becomes 'session-.jsonl').
  if (worker.state_dir !== undefined) {
    assert.ok(
      typeof worker.state_pattern === 'string' && worker.state_pattern.length > 0,
      `${where} declares state_dir but no state_pattern — stuck-detection would scan nothing`
    );
  }
  if (worker.state_pattern !== undefined) {
    const pattern: string = worker.state_pattern;
    assert.ok(
      typeof worker.state_dir === 'string' && worker.state_dir.length > 0,
      `${where} declares state_pattern '${pattern}' but no state_dir`
    );
    const starCount = (pattern.match(/\*/g) ?? []).length;
    assert.ok(starCount <= 1, `${where} state_pattern '${pattern}' has multiple '*' — unsupported by findLatestStateFile`);
    assert.ok(
      starCount === 0 || pattern.startsWith('*'),
      `${where} state_pattern '${pattern}' places '*' mid-pattern; findLatestStateFile strips the '*' and suffix-matches, so this matches nothing`
    );
    assert.ok(
      pattern.includes('.'),
      `${where} state_pattern '${pattern}' has no file extension to suffix-match on`
    );
    assert.ok(
      !pattern.includes('/') && !pattern.includes('\\'),
      `${where} state_pattern '${pattern}' contains a path separator; it is matched against bare filenames`
    );
  }
}

describe('initCommand default config — worker block self-consistency', () => {
  it('every scaffolded worker declares a coherent transport, flag set, and state pattern', async () => {
    await initCommand();
    const config = parseYaml(await readFile(configPath(), 'utf8'));
    assert.ok(Array.isArray(config.workers) && config.workers.length > 0, 'default config should scaffold workers');
    for (const worker of config.workers) {
      assertWorkerSelfConsistent(worker, 'init.ts DEFAULT_CONFIG');
    }
  });

  it('examples/config.yaml.example workers are self-consistent too', async () => {
    const exampleConfig = parseYaml(await readFile(EXAMPLE_CONFIG_PATH, 'utf8'));
    assert.ok(Array.isArray(exampleConfig.workers) && exampleConfig.workers.length > 0, 'example should document workers');
    for (const worker of exampleConfig.workers) {
      assertWorkerSelfConsistent(worker, 'examples/config.yaml.example');
    }
  });

  it('worker priorities are unique so failover order is deterministic', async () => {
    await initCommand();
    const config = parseYaml(await readFile(configPath(), 'utf8'));
    const priorities = config.workers.map((w: any) => w.priority);
    assert.equal(
      new Set(priorities).size,
      priorities.length,
      `duplicate worker priorities in init.ts DEFAULT_CONFIG: ${JSON.stringify(
        config.workers.map((w: any) => [w.name, w.priority])
      )}`
    );
  });
});

// AI-264 WP-2 (FT4): the fresh-install scaffold carries claude+codex ACTIVE and one
// COMMENTED opencode free-tier example; the operator-private agy/zclaude shims are gone.
describe('initCommand default config — fresh-install worker set (AI-264 FT4)', () => {
  it('DEFAULT_CONFIG passes assertNoOperatorPaths', () => {
    assert.doesNotThrow(() => assertNoOperatorPaths(DEFAULT_CONFIG));
  });

  it('has no active agy/zclaude rows and exactly one commented opencode row', () => {
    assert.ok(!/^\s*-\s*name:\s*agyb/m.test(DEFAULT_CONFIG), 'agy must not be scaffolded');
    assert.ok(!/^\s*-\s*name:\s*zclaudeb/m.test(DEFAULT_CONFIG), 'zclaude must not be scaffolded');
    assert.ok(!/gemini-3\./.test(DEFAULT_CONFIG.split('\nbg_tasks:')[0]), 'no hardcoded gemini model catalog in the workers block');
    assert.equal((DEFAULT_CONFIG.match(/^\s*# - name: opencode$/gm) ?? []).length, 1);
    assert.ok(!/^\s*-\s*name:\s*opencodeb/m.test(DEFAULT_CONFIG), 'opencode row must be commented, not active');
  });

  it('parsed workers are exactly claude(1) and codex(2)', async () => {
    await initCommand();
    const config = parseYaml(await readFile(configPath(), 'utf8'));
    assert.deepEqual(config.workers.map((w: any) => [w.name, w.priority]), [['claude', 1], ['codex', 2]]);
  });

  it('the commented opencode row is the provision.ts generateWorkerConfig row, verbatim (no drift)', () => {
    // generateWorkerConfig emits an ACTIVE row at priority 1 for a lone opencode;
    // the scaffold must be the same text with the row lines commented, priority 3.
    const generated = generateWorkerConfig(['opencode']).split('\n').filter((l) => l.length > 0);
    // Drop the generator's file header + `workers:` key; the row starts at its own comment.
    const rowStart = generated.findIndex((l) => l.includes('opencode free tier'));
    assert.ok(rowStart >= 0, 'generateWorkerConfig opencode row comment not found');
    const expected = generated
      .slice(rowStart)
      .map((l) => (l.startsWith('  #') ? l : '  # ' + l.slice(2)))
      .map((l) => l.replace(/priority: 1$/, 'priority: 3'))
      .join('\n');
    assert.ok(
      DEFAULT_CONFIG.includes(expected),
      `scaffold's opencode block drifted from provision.ts generateWorkerConfig:\n${expected}`
    );
  });

  it('init run twice on the same PA_HOME is idempotent (second run changes no file bytes)', async () => {
    const snapshot = async (): Promise<Map<string, string>> => {
      const out = new Map<string, string>();
      const walk = async (dir: string): Promise<void> => {
        for (const e of await readdir(dir, { withFileTypes: true })) {
          const full = join(dir, e.name);
          if (e.isDirectory()) await walk(full);
          else out.set(full, await readFile(full, 'latin1'));
        }
      };
      await walk(process.env.PA_HOME ?? tempDir);
      return out;
    };
    await initCommand();
    const first = await snapshot();
    await initCommand();
    const second = await snapshot();
    assert.deepEqual([...second.keys()].sort(), [...first.keys()].sort(), 'second run created/removed files');
    for (const [f, bytes] of first) assert.equal(second.get(f), bytes, `second init changed ${f}`);
  });

  it('next-steps block leads with the POSIX cp line, PowerShell second (F9)', async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try { await initCommand(); } finally { console.log = orig; }
    const text = lines.join('\n');
    const posix = text.indexOf('cp -r examples/skills/reminders');
    const ps = text.indexOf('Copy-Item -Recurse examples/skills/reminders');
    assert.ok(posix >= 0 && ps >= 0 && posix < ps, 'POSIX line must precede the PowerShell line');
  });
});

describe('initCommand vs examples/config.yaml.example — drift guard', () => {
  it("every init worker's rate_limit_patterns is a subset of the example's same-named worker", async () => {
    await initCommand();
    const initConfig = parseYaml(await readFile(configPath(), 'utf8'));

    const exampleConfig = parseYaml(await readFile(EXAMPLE_CONFIG_PATH, 'utf8'));
    const exampleByName = new Map<string, any>(exampleConfig.workers.map((w: any) => [w.name, w]));

    for (const initWorker of initConfig.workers) {
      const exampleWorker = exampleByName.get(initWorker.name);
      assert.ok(exampleWorker, `examples/config.yaml.example is missing a '${initWorker.name}' worker that init.ts scaffolds`);
      const initPatterns: string[] = initWorker.rate_limit_patterns ?? [];
      const examplePatterns: string[] = exampleWorker.rate_limit_patterns ?? [];
      for (const pattern of initPatterns) {
        assert.ok(
          examplePatterns.includes(pattern),
          `init.ts's ${initWorker.name} worker has rate_limit_pattern '${pattern}' that examples/config.yaml.example's ${initWorker.name} worker lacks — drift detected`
        );
      }
    }
  });

  it('the two scaffolds agree on args, transport, priority, and state files per worker', async () => {
    await initCommand();
    const initConfig = parseYaml(await readFile(configPath(), 'utf8'));
    const exampleConfig = parseYaml(await readFile(EXAMPLE_CONFIG_PATH, 'utf8'));
    const exampleByName = new Map<string, any>(exampleConfig.workers.map((w: any) => [w.name, w]));

    // Both scaffolds were wrong about agy in the SAME way, so a same-value
    // comparison alone cannot catch a bad fact — that is what the pinned-fact
    // test above is for. This one stops a HALF-fix: correcting one scaffold and
    // leaving the other stale.
    for (const initWorker of initConfig.workers) {
      const exampleWorker = exampleByName.get(initWorker.name);
      assert.ok(exampleWorker, `examples/config.yaml.example is missing a '${initWorker.name}' worker that init.ts scaffolds`);
      for (const field of ['args', 'input_mode', 'output_format', 'priority', 'state_dir', 'state_pattern']) {
        assert.deepEqual(
          initWorker[field],
          exampleWorker[field],
          `${initWorker.name}.${field} differs between init.ts and examples/config.yaml.example — ` +
            `init=${JSON.stringify(initWorker[field])} example=${JSON.stringify(exampleWorker[field])}`
        );
      }
    }
  });
});

describe('initCommand topic-brains scaffolding', () => {
  it('creates topic-brains directory with empty EXEMPT.json', async () => {
    await initCommand();
    const exemptPath = join(process.env.PA_HOME ?? '', 'topic-brains', 'EXEMPT.json');
    const exemptContent = await readFile(exemptPath, 'utf8');
    assert.deepEqual(JSON.parse(exemptContent), {}, 'EXEMPT.json should be initialized with empty object');
  });
});

// --- Phase 3 (C9): the keep-a-copy "yes" must MATERIALIZE into the freshly
// scaffolded config (enabled:true + the explicit end_of_day cadence), not
// just print notes. KNOWN-BAD witness: the pre-phase-3 init wrote
// DEFAULT_CONFIG (enabled:false) unconditionally and never consulted the
// ladder's gitWorkflow result — the notes promised a config that never
// existed. The `any`-typed opts object keeps the red proof compilable against
// the HEAD sources (which lack the test seams).
describe('initCommand --provision git_workflow materialization (phase 3, C9)', () => {
  const savedCwd = process.cwd();

  afterEach(() => {
    process.chdir(savedCwd);
  });

  function provisionOpts(answers: string[]): any {
    const lines: string[] = [];
    return {
      provision: true,
      provisionDiscovery: { clis: [], keys: [] },
      provisionIo: {
        lines,
        print: (l: string) => lines.push(l),
        ask: async (_question: string) => answers.shift() ?? 'no',
      },
    };
  }

  async function makeGitRepo(originUrl: string | null): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'wpd-init-'));
    const run = (args: string[]) =>
      new Promise<void>((resolve, reject) =>
        execFile('git', args, { cwd: dir, windowsHide: true }, (err) => (err ? reject(err) : resolve())),
      );
    await run(['init', '-q']);
    if (originUrl) await run(['remote', 'add', 'origin', originUrl]);
    return dir;
  }

  // pushcad wave (2026-11-18): the materialized block carries `push: false` —
  // the scaffold never auto-enables pushes; the operator opts in via the knob.
  const MATERIALIZED = /git_workflow:\r?\n  enabled: true\r?\n  commit: end_of_day\r?\n  report: quiet\r?\n  push: false/;

  it('KNOWN-BAD for C9: a yes answer materializes enabled:true + commit/report in the scaffolded config', async () => {
    const repo = await makeGitRepo('https://github.com/example-user/example-pa.git');
    process.chdir(repo);
    await initCommand(provisionOpts(['no', 'yes']));
    const text = await readFile(configPath(), 'utf8');
    assert.match(text, MATERIALIZED, 'the scaffolded git_workflow block must be materialized to the end-of-day cadence');
    const config = parseYaml(text);
    assert.deepEqual(config.git_workflow, { enabled: true, commit: 'end_of_day', report: 'quiet', push: false });
  });

  it('a canonical origin prints CANONICAL_ORIGIN_NOTE instead of the fork note and leaves enabled:false', async () => {
    const repo = await makeGitRepo('https://github.com/example-owner/personal-agent-os.git');
    process.chdir(repo);
    const opts = provisionOpts(['no', 'yes']);
    await initCommand(opts);
    const optsAny = opts as any;
    assert.ok(
      optsAny.provisionIo.lines.some((l: string) => l.includes('canonical framework repo')),
      `canonical note expected; got: ${JSON.stringify(optsAny.provisionIo.lines)}`,
    );
    assert.ok(
      !optsAny.provisionIo.lines.some((l: string) => l.includes('YOUR OWN fork')),
      'the fork-PR note must not print for a canonical-framework origin',
    );
    const config = parseYaml(await readFile(configPath(), 'utf8'));
    assert.deepEqual(config.git_workflow, { enabled: false }, 'a canonical origin keeps the scaffold run-only');
  });

  it('a no answer leaves the scaffold untouched', async () => {
    const repo = await makeGitRepo('https://github.com/example-user/example-pa.git');
    process.chdir(repo);
    await initCommand(provisionOpts(['no', 'no']));
    const config = parseYaml(await readFile(configPath(), 'utf8'));
    assert.deepEqual(config.git_workflow, { enabled: false }, 'a "no" answer never enables git_workflow');
    const text = await readFile(configPath(), 'utf8');
    assert.doesNotMatch(text, MATERIALIZED);
  });
});
