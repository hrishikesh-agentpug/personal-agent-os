import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSkill, createTempSecrets, cleanup } from './helpers.js';
import { runCommand, buildSkillProvenanceEnv } from '../src/commands/run.js';
import type { WorkerConfig } from '../src/types.js';

// unified-routing-brain WP-0G, G3: catchup computes ONE `missedAt` per due
// slot (`catchup.ts:609`) and threads it into the dispatch as a raw ISO
// instant so each caller derives its own occurrence key (skill name +
// calendar granularity) — never a pre-formatted key. `runCommand` gains an
// optional 6th parameter `occurrenceAt?: string`; the cmd-skill shell path
// and the LLM-worker `getEnv` closure both stamp PA_SKILL_OCCURRENCE only
// when it is present. A manual `pa run <skill>` (no catchup, no 6th arg)
// must see NO env var at all — not an empty string — matching every
// caller's documented "absent -> derive from now" fallback.

process.env.PA_NOTIFY_DISABLED = '1';

const OCCURRENCE_AT = '2026-09-28T10:15:00.000Z';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-occurrence-env-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  delete process.env.PA_SKILL_OCCURRENCE;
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

/** Dumps PA_SKILL_OCCURRENCE presence/value as JSON on stdout. */
async function writeOccurrenceDumpScript(): Promise<string> {
  return writeScript('occdump.js', [
    'const present = Object.prototype.hasOwnProperty.call(process.env, "PA_SKILL_OCCURRENCE");',
    'process.stdout.write(JSON.stringify({',
    '  present,',
    '  value: present ? process.env.PA_SKILL_OCCURRENCE : null,',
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

describe('buildSkillProvenanceEnv — occurrenceAt', () => {
  it('stamps PA_SKILL_OCCURRENCE when occurrenceAt is passed', () => {
    const env = buildSkillProvenanceEnv(makeWorker({ name: 'w1' }), OCCURRENCE_AT);
    assert.equal(env?.PA_SKILL_OCCURRENCE, OCCURRENCE_AT);
  });

  it('omits PA_SKILL_OCCURRENCE entirely when occurrenceAt is absent', () => {
    const env = buildSkillProvenanceEnv(makeWorker({ name: 'w1' }));
    assert.equal('PA_SKILL_OCCURRENCE' in (env ?? {}), false);
  });
});

describe('runCommand occurrenceAt — cmd skill', () => {
  it('stamps PA_SKILL_OCCURRENCE into the cmd shell child env when passed', async () => {
    const dumpScript = await writeOccurrenceDumpScript();
    const cmdPath = dumpScript.split('\\').join('/');
    await createTempConfig(tempDir, []);
    await createTempSkill(tempDir, 'cmd-occ-skill', [
      '---',
      `cmd: "node ${cmdPath}"`,
      '---',
      'unused prompt',
    ].join('\n'));

    const result = await runCommand('cmd-occ-skill', [], 0, undefined, undefined, OCCURRENCE_AT);
    assert.equal(result.success, true);
    const env = JSON.parse(result.output ?? 'null');
    assert.equal(env?.present, true);
    assert.equal(env?.value, OCCURRENCE_AT);
  });

  it('omits PA_SKILL_OCCURRENCE from the cmd shell child env when the 6th arg is omitted', async () => {
    const dumpScript = await writeOccurrenceDumpScript();
    const cmdPath = dumpScript.split('\\').join('/');
    await createTempConfig(tempDir, []);
    await createTempSkill(tempDir, 'cmd-occ-skill-absent', [
      '---',
      `cmd: "node ${cmdPath}"`,
      '---',
      'unused prompt',
    ].join('\n'));

    const result = await runCommand('cmd-occ-skill-absent');
    assert.equal(result.success, true);
    const env = JSON.parse(result.output ?? 'null');
    assert.equal(env?.present, false);
    assert.equal(env?.value, null);
  });
});

describe('runCommand occurrenceAt — LLM-worker skill', () => {
  it('stamps PA_SKILL_OCCURRENCE into the worker child env when passed (preferred-worker path)', async () => {
    const dumpScript = await writeOccurrenceDumpScript();
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [dumpScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await createTempSkill(tempDir, 'pref-occ-skill', [
      '---',
      'worker: w1',
      '---',
      'prompt',
    ].join('\n'));

    const result = await runCommand('pref-occ-skill', [], 0, undefined, undefined, OCCURRENCE_AT);
    assert.equal(result.success, true);
    const env = JSON.parse(result.output ?? 'null');
    assert.equal(env?.present, true);
    assert.equal(env?.value, OCCURRENCE_AT);
  });

  it('omits PA_SKILL_OCCURRENCE from the worker child env when the 6th arg is omitted (failover path)', async () => {
    const dumpScript = await writeOccurrenceDumpScript();
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [dumpScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await createTempSkill(tempDir, 'occ-skill-absent', 'prompt');

    const result = await runCommand('occ-skill-absent');
    assert.equal(result.success, true);
    const env = JSON.parse(result.output ?? 'null');
    assert.equal(env?.present, false);
    assert.equal(env?.value, null);
  });
});
