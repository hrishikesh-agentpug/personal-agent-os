import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempSkill, createTempConfig, cleanup } from './helpers.js';
import { runCommand, PA_RUNTIME_BLOCK } from '../src/commands/run.js';
import { writeFile, mkdir, readFile, readdir, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { InstalledFile, InstalledIntegration } from '../src/lib/integrations/store.js';

// Phase-5 integrations layer (PHASE5-SPEC §4.10 + §4.8.1/§4.8.2): the pa run
// integration gate, the runtime-block pointer, and the inject_triggers index.

let tempDir: string;
let scriptDir: string;
let markerPath: string;

const OVERLAY_ABSENT = () => process.env.PA_TEST_LOG_HOME
  ? join(process.env.PA_TEST_LOG_HOME, 'integrations-overlay-absent')
  : undefined;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-run-gate-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  markerPath = join(scriptDir, 'worker-ran.marker');
});

afterEach(async () => {
  if (OVERLAY_ABSENT()) process.env.PA_INTEGRATIONS_OVERLAY_DIR = OVERLAY_ABSENT();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

async function writeInstalled(entries: Record<string, InstalledIntegration>): Promise<void> {
  const dir = join(tempDir, 'integrations');
  await mkdir(dir, { recursive: true });
  const file: InstalledFile = { schema: 1, integrations: entries };
  await writeFile(join(dir, 'installed.json'), JSON.stringify(file, null, 2) + '\n', 'utf8');
}

function demoRecord(health: 'healthy' | 'degraded', detail = 'ok'): InstalledIntegration {
  const now = new Date().toISOString();
  return {
    name: 'demo',
    repo: 'file:///x',
    ref: '0'.repeat(40),
    origin: 'overlay',
    installedAt: now,
    updatedAt: now,
    skill: { name: 'demo-skill', path: join(tempDir, 'skills', 'demo-skill', 'skill.md'), sha256: 'x' },
    adapt: { mode: 'none', status: 'skipped', at: now, detail: 'not needed' },
    health: { status: health, checkedAt: now, detail, consecutiveFailures: health === 'degraded' ? 1 : 0 },
    warnings: [],
  };
}

async function readLastRunMeta(skillName: string): Promise<any> {
  const logDir = join(tempDir, 'logs', skillName);
  const files = await readdir(logDir);
  const metaFile = files.find((f) => f.endsWith('.meta'));
  assert.ok(metaFile, 'run .meta file should exist');
  return JSON.parse(await readFile(join(logDir, metaFile), 'utf8'));
}

async function createGateSkill(name = 'demo-user'): Promise<void> {
  await createTempSkill(tempDir, name, [
    '---',
    'requires:',
    '  - integration:demo',
    '---',
    'Run the demo integration.',
  ].join('\n'));
}

const NOT_INSTALLED_MSG = "Skill 'demo-user' requires the 'demo' integration, which is not installed. Install it: pa integration add demo";

describe('run integration gate', () => {
  it('refuses a skill whose integration is not installed', async () => {
    await createGateSkill();
    const workerScript = await writeScript('marker.js', `
      const fs = require('fs');
      let arg = process.argv[2];
      const content = arg.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg;
      fs.writeFileSync(${JSON.stringify(markerPath)}, 'ran');
      process.stdout.write('ok');
    `);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [workerScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);

    const result = await runCommand('demo-user');
    assert.equal(result.success, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.error, NOT_INSTALLED_MSG);

    const meta = await readLastRunMeta('demo-user');
    assert.equal(meta.status, 'error', 'the refusal must be a RECORDED failed run, never a throw');
    assert.equal(existsSync(markerPath), false,
      'KNOWN-BAD witness: with the gate removed the worker marker appears');
  });

  it('a degraded integration refuses with alreadyAlertedPaSupport true', async () => {
    await createGateSkill();
    await writeInstalled({ demo: demoRecord('degraded', 'health script failed') });
    const workerScript = await writeScript('marker2.js', `
      const fs = require('fs');
      let arg = process.argv[2];
      const content = arg.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg;
      fs.writeFileSync(${JSON.stringify(markerPath)}, 'ran');
      process.stdout.write('ok');
    `);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [workerScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);

    const result = await runCommand('demo-user');
    assert.equal(result.success, false);
    assert.equal(result.alreadyAlertedPaSupport, true);
    assert.match(result.error!, /unhealthy \(health script failed\)\. Check it: pa integration check demo/);
    assert.equal(existsSync(markerPath), false);
  });

  it('a healthy integration runs the worker', async () => {
    await createGateSkill();
    await writeInstalled({ demo: demoRecord('healthy') });
    const workerScript = await writeScript('marker3.js', `
      const fs = require('fs');
      let arg = process.argv[2];
      const content = arg.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg;
      fs.writeFileSync(${JSON.stringify(markerPath)}, 'ran');
      process.stdout.write('ok');
    `);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [workerScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);

    const result = await runCommand('demo-user');
    assert.equal(result.success, true);
    assert.equal(existsSync(markerPath), true, 'a healthy integration lets the worker run');
  });

  it('the runtime block ends with the integration pointer and stays within 900 chars', () => {
    const block = '\n\n## PA runtime (this run)\n' + PA_RUNTIME_BLOCK;
    assert.ok(block.length <= 900, `block is ${block.length} chars — must stay <=900`);
    assert.ok(
      block.endsWith('check what exists: `pa integration list`.'),
      'the runtime block must end with the tier-0 integration pointer',
    );
  });

  it('inject_triggers lists an installable catalog entry', async () => {
    const overlay = join(tempDir, 'overlay');
    await mkdir(overlay, { recursive: true });
    await writeFile(join(overlay, 'demo.md'), [
      '---',
      'schema: 1',
      'name: demo',
      'when_to_use: A demo integration used by the test suite only.',
      'visibility: private',
      'placement_tier: 3',
      'tos_review: "test fixture only"',
      'secrets: []',
      'requires: []',
      'health:',
      '  command: ["{python}", "src/health.py"]',
      '  timeout_s: 30',
      'skill:',
      '  name: demo-skill',
      '  path: skill/skill.md',
      'adapt: none',
      'repo: file:///x',
      `ref: ${'0'.repeat(39)}a`,
      '---',
      'Test fixture body.',
    ].join('\n') + '\n', 'utf8');
    process.env.PA_INTEGRATIONS_OVERLAY_DIR = overlay;

    const echoScript = await writeScript('echo.js', `
      const fs = require('fs');
      let arg = process.argv[2];
      process.stdout.write(arg.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg);
    `);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [echoScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);
    await createTempSkill(tempDir, 'main-skill', '---\ninject_triggers: true\n---\nmain prompt');

    await runCommand('main-skill');

    const logDir = join(tempDir, 'logs', 'main-skill');
    const files = await readdir(logDir);
    const logFile = files.find((f) => f.endsWith('.log'));
    assert.ok(logFile, 'run log should exist');
    const output = await readFile(join(logDir, logFile), 'utf8');
    assert.ok(
      output.includes('[demo] A demo integration used by the test suite only. (installable: pa integration add demo)'),
      'the installable integration entry must render first in the injected roster',
    );
  });
});
