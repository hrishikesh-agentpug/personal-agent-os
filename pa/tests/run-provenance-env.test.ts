import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { writeFile, mkdir, rm } from 'fs/promises';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSkill, createTempSecrets, cleanup } from './helpers.js';
import { runCommand, buildSkillProvenanceEnv } from '../src/commands/run.js';
import { setKnownCliDefaultModelsProvider } from '../src/lib/tunables.js';
import { walkUpToRepoRoot } from '../src/lib/git-root.js';
import type { WorkerConfig } from '../src/types.js';

// Same rationale as run.test.ts: handleSkillResult's failure path fires
// notifyUser; a bare `node --test dist/tests/*.test.js` has no preload, so the
// flag is pinned at module scope and never restored.
process.env.PA_NOTIFY_DISABLED = '1';

// WP-T3 (2026-09-22 provenance-telemetry wave): `pa run` never passed
// RunOptions.getEnv, so EVERY LLM-worker skill dispatch reached the child with
// no PA_WORKER_* provenance — worker_cli/model/effort stayed NULL on every
// skill-created voice-inbox task. This suite pins (a) the env builder's field
// semantics, (b) the wire-at-every-callsite invariant via a source pin
// (exactly 2 `getEnv: (w) => buildSkillProvenanceEnv(w, occurrenceAt)` sites
// — the preferred-worker executeWorker call and the failover RunOptions;
// unified-routing-brain WP-0G, G3, threads catchup's `missedAt` through as
// `occurrenceAt`, so the bare `getEnv: buildSkillProvenanceEnv` form this pin
// used before G3 no longer appears — the closure is the wired form now), and
// (c) end-to-end behaviour: a fake worker dumping its env proves the resolved
// identity reaches the child on both dispatch paths AND that a failover hop
// stamps its own config, not the first candidate's.

let tempDir: string;
let scriptDir: string;

const PROV_KEYS = ['PA_WORKER_CLI', 'PA_WORKER_MODEL', 'PA_WORKER_EFFORT'] as const;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-run-prov-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  // The child inherits this process's env — a stray PA_WORKER_* in the suite
  // environment would masquerade as stamped provenance. Clear all three.
  for (const k of PROV_KEYS) delete process.env[k];
});

afterEach(async () => {
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

/** Fake worker: dump the three provenance env keys to stdout as JSON. */
async function writeEnvDumpScript(): Promise<string> {
  return writeScript('envdump.js', [
    'process.stdout.write(JSON.stringify({',
    '  cli: process.env.PA_WORKER_CLI ?? null,',
    '  model: process.env.PA_WORKER_MODEL ?? null,',
    '  effort: process.env.PA_WORKER_EFFORT ?? null,',
    '}));',
  ].join('\n'));
}

function makeWorker(over: Partial<WorkerConfig>): WorkerConfig {
  return {
    name: 'w-test',
    command: 'node',
    args: [],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    ...over,
  };
}

describe('buildSkillProvenanceEnv', () => {
  it('stamps only PA_WORKER_CLI when the worker resolves no model/effort', () => {
    const env = buildSkillProvenanceEnv(makeWorker({ name: 'w1' }));
    assert.deepEqual(env, { PA_WORKER_CLI: 'w1' });
  });

  it('stamps all three keys when model and effort are ACTUALLY PINNED (args pins) — D12', () => {
    const env = buildSkillProvenanceEnv(makeWorker({
      name: 'w2',
      args: ['--model', 'm-test', '--effort', 'e-test'],
      tunables: {
        model: { args: ['--model', '{value}'] },
        effort: { args: ['--effort', '{value}'] },
      },
    }));
    assert.equal(env?.PA_WORKER_CLI, 'w2');
    assert.equal(env?.PA_WORKER_MODEL, 'm-test');
    assert.equal(env?.PA_WORKER_EFFORT, 'e-test');
  });

  // SUPERSEDED (failover-worker-attribution WP-1, D12): the old assertion here
  // was "tunable defaults stamp all three keys". D12 records only what the
  // operator chose, never spec.default — even though resolveTunableArgs DOES
  // emit a spec.default into argv on the bot path (dispatch.ts
  // buildDispatchExtraArgs/buildTopicTierExtraArgs); the provenance resolvers
  // ignore it by tier.
  it('D12: a spec.default never stamps model or effort (superseded: defaults stamped all three keys)', () => {
    const env = buildSkillProvenanceEnv(makeWorker({
      name: 'w2d',
      tunables: {
        model: { args: ['--model', '{value}'], default: 'm-test' },
        effort: { args: ['--effort', '{value}'], default: 'e-test' },
      },
    }));
    assert.deepEqual(env, { PA_WORKER_CLI: 'w2d' });
  });

  it('stamps the args-pinned model value (pin beats the tunable spec)', () => {
    const env = buildSkillProvenanceEnv(makeWorker({
      name: 'w3',
      args: ['--model', 'pinned-model'],
      tunables: {
        model: { args: ['--model', '{value}'] },
      },
    }));
    assert.equal(env?.PA_WORKER_CLI, 'w3');
    assert.equal(env?.PA_WORKER_MODEL, 'pinned-model');
    assert.equal(env?.PA_WORKER_EFFORT, undefined);
  });

  it('stamps NO model for a declared-unset worker when no default map is available (honesty contract)', () => {
    // Model-SOT WP-3: run.ts wires the default-model provider to the catalog
    // reader at module scope. Under this test's fresh temp PA_HOME there is
    // no model-catalog.json, so the provider yields {} — the declared-but-
    // unset claude worker must stamp NO PA_WORKER_MODEL (unverifiable stays
    // NULL, never a guessed default). Effort still stamps: KNOWN_CLI_DEFAULT_EFFORTS
    // is untouched by the wave.
    // SUPERSEDED (WP-1, D12): effort used to stamp 'high' from
    // KNOWN_CLI_DEFAULT_EFFORTS; a known default is not a pin, so it is NULL now.
    const env = buildSkillProvenanceEnv(makeWorker({
      name: 'claude',
      tunables: {
        model: { args: ['--model', '{value}'] },
        effort: { args: ['--effort', '{value}'] },
      },
    }));
    assert.equal(env?.PA_WORKER_CLI, 'claude');
    assert.equal(env?.PA_WORKER_MODEL, undefined);
    assert.equal(env?.PA_WORKER_EFFORT, undefined);
  });

  it('a provider-set default model and a known default effort NEVER stamp (superseded: they stamped opus/high — D12)', () => {
    // Provider injected with a fixture map (what a present catalog would
    // supply). It feeds the display resolver only; provenance needs a pin.
    setKnownCliDefaultModelsProvider(() => ({ claude: 'opus' }));
    try {
      const env = buildSkillProvenanceEnv(makeWorker({
        name: 'claude',
        tunables: {
          model: { args: ['--model', '{value}'] },
          effort: { args: ['--effort', '{value}'] },
        },
      }));
      assert.equal(env?.PA_WORKER_CLI, 'claude');
      assert.equal(env?.PA_WORKER_MODEL, undefined);
      assert.equal(env?.PA_WORKER_EFFORT, undefined);
    } finally {
      setKnownCliDefaultModelsProvider(() => ({}));
    }
  });

  it('PEW1: spec.default plus a provider-injected default, no pin -> no PA_WORKER_MODEL (red on HEAD: it stamped catalog-y)', () => {
    setKnownCliDefaultModelsProvider(() => ({ zclaude: 'glm-5.3' }));
    try {
      const env = buildSkillProvenanceEnv(makeWorker({
        name: 'zclaude',
        tunables: { model: { args: ['--model', '{value}'], default: 'catalog-y' } },
      }));
      assert.equal(env?.PA_WORKER_MODEL, undefined);
      assert.deepEqual(env, { PA_WORKER_CLI: 'zclaude' });
    } finally {
      setKnownCliDefaultModelsProvider(() => ({}));
    }
  });

  it('PE1: a hop\'s model/effort override the defaults, and the routing bag lands last (WP-A7)', () => {
    const env = buildSkillProvenanceEnv(makeWorker({
      name: 'w1',
      tunables: {
        model: { args: ['--model', '{value}'], default: 'm1' },
        effort: { args: ['--effort', '{value}'], default: 'e1' },
      },
    }), undefined, { hop: { worker: 'w1', model: 'm2', effort: 'high' }, routingEnv: { PA_ROUTING_DECISION: 'router' } });
    assert.equal(env?.PA_WORKER_MODEL, 'm2');
    assert.equal(env?.PA_WORKER_EFFORT, 'high');
    assert.equal(env?.PA_ROUTING_DECISION, 'router');
  });

  it('PE2: a knobless worker never stamps a hop\'s model — the stamp never outruns the argv (WP-A7)', () => {
    const env = buildSkillProvenanceEnv(makeWorker({ name: 'k' }), undefined, { hop: { worker: 'k', model: 'm2' } });
    assert.notEqual(env?.PA_WORKER_MODEL, 'm2');
  });
});

describe('run.ts getEnv wiring — source pin', () => {
  it('getEnv: (w) => buildSkillProvenanceEnv(w, occurrenceAt, routeStampFor(w)) appears at exactly BOTH dispatch sites', () => {
    // The wire-at-every-callsite defect class: the preferred-worker
    // executeWorker options AND the failover RunOptions must each carry the
    // per-hop env hook — a count of 1 means one path silently stamps nothing.
    // WP-0G, G3: the hook is now a closure capturing `occurrenceAt` (the
    // per-run PA_SKILL_OCCURRENCE value) AND the WP-A7 routing stamp
    // (`routeStampFor(w)`) — a site reverted to the bare
    // `getEnv: buildSkillProvenanceEnv` form (no occurrenceAt) or to the
    // pre-A7 two-argument closure must fail this pin, not silently pass it.
    const repoRoot = walkUpToRepoRoot(dirname(__filename));
    const src = readFileSync(join(repoRoot, 'pa/src/commands/run.ts'), 'utf8');
    const PIN = 'getEnv: (w) => buildSkillProvenanceEnv(w, occurrenceAt, routeStampFor(w))';
    const occurrences = src.split(PIN).length - 1;
    assert.equal(
      occurrences,
      2,
      `expected exactly 2 '${PIN}' sites in run.ts (preferred + failover), found ${occurrences}`,
    );
  });
});

describe('runCommand provenance env — behavioral', () => {
  it('failover dispatch stamps resolved PA_WORKER_* into the child env', async () => {
    const dumpScript = await writeEnvDumpScript();
    await createTempConfig(tempDir, [
      {
        name: 'w1', command: 'node', args: [dumpScript, '--model', 'm-w1', '--effort', 'e-w1'], check: 'echo ok', priority: 1, rate_limit_patterns: [],
        tunables: {
          model: { args: ['--model', '{value}'] },
          effort: { args: ['--effort', '{value}'] },
        },
      },
    ]);
    await createTempSkill(tempDir, 'prov-skill', 'prompt');

    const result = await runCommand('prov-skill');
    assert.equal(result.success, true);
    const env = JSON.parse(result.output ?? 'null');
    assert.equal(env?.cli, 'w1');
    assert.equal(env?.model, 'm-w1');
    assert.equal(env?.effort, 'e-w1');
  });

  it('preferred-worker dispatch stamps resolved PA_WORKER_* into the child env', async () => {
    const dumpScript = await writeEnvDumpScript();
    await createTempConfig(tempDir, [
      {
        name: 'w1', command: 'node', args: [dumpScript, '--model', 'm-w1'], check: 'echo ok', priority: 1, rate_limit_patterns: [],
        tunables: {
          model: { args: ['--model', '{value}'] },
        },
      },
    ]);
    await createTempSkill(tempDir, 'pref-skill', [
      '---',
      'worker: w1',
      '---',
      'prompt',
    ].join('\n'));

    const result = await runCommand('pref-skill');
    assert.equal(result.success, true);
    const env = JSON.parse(result.output ?? 'null');
    assert.equal(env?.cli, 'w1');
    assert.equal(env?.model, 'm-w1');
    assert.equal(env?.effort, null);
  });

  it('a failover hop stamps its OWN identity, not the first candidate\'s', async () => {
    const failScript = await writeScript('fail.js', 'process.stderr.write("boom"); process.exit(1);');
    const dumpScript = await writeEnvDumpScript();
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [failScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      {
        name: 'w2', command: 'node', args: [dumpScript, '--model', 'm-w2'], check: 'echo ok', priority: 2, rate_limit_patterns: [],
        tunables: {
          model: { args: ['--model', '{value}'] },
        },
      },
    ]);
    await createTempSkill(tempDir, 'hop-skill', 'prompt');

    const result = await runCommand('hop-skill');
    assert.equal(result.success, true);
    const env = JSON.parse(result.output ?? 'null');
    assert.equal(env?.cli, 'w2');
    assert.equal(env?.model, 'm-w2');
    assert.equal(env?.effort, null);
  });
});
