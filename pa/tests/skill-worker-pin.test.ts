// `worker_pin` as a LOADER field (unified-routing-brain phase A, WP-A7, S21/S22).
//
// `loadSkill` builds `SkillFrontmatter` as an explicit whitelist, so a
// frontmatter key that nobody adds there is silently dropped — which is
// exactly how a skill that says `worker_pin: hard` would keep re-routing
// itself and look like a router bug. These cases pin the whitelist, the two
// S22 warnings, and the serializeSkillMd round trip (the self-improver's
// in-place fix rewrites skill.md from the loaded object, so a missing line in
// the serializer would strip the pin again).

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempSkill, cleanup } from './helpers.js';
import { loadSkill } from '../src/skills.js';
import { serializeSkillMd } from '../src/drafts.js';

let tempDir: string;
let warns: string[];

beforeEach(async () => {
  tempDir = await createTempPaHome();
  warns = [];
  const orig = console.warn;
  console.warn = (m: unknown) => { warns.push(String(m)); };
  afterEach(() => { console.warn = orig; });
});

afterEach(async () => {
  await cleanup(tempDir);
});

function md(frontmatter: string): string {
  return `---\n${frontmatter}\n---\nbody text`;
}

describe('loadSkill — worker_pin (S21/S22)', () => {
  it('WP1: `worker: agy` + `worker_pin: hard` loads as hard', async () => {
    await createTempSkill(tempDir, 'wp1', md('worker: agy\nworker_pin: hard'));
    const skill = await loadSkill('wp1');
    assert.equal(skill.frontmatter.worker_pin, 'hard');
    assert.equal(skill.frontmatter.worker, 'agy');
  });

  it('WP2: the value is case-insensitive — HINT loads as hint', async () => {
    await createTempSkill(tempDir, 'wp2', md('worker: agy\nworker_pin: HINT'));
    const skill = await loadSkill('wp2');
    assert.equal(skill.frontmatter.worker_pin, 'hint');
  });

  it('WP3: `worker_pin: agy` warns and drops — the config-level `worker_pin: <name>` key is a likely slip', async () => {
    await createTempSkill(tempDir, 'wp3', md('worker: agy\nworker_pin: agy'));
    const skill = await loadSkill('wp3');
    assert.equal(skill.frontmatter.worker_pin, undefined);
    assert.deepEqual(
      warns,
      ["[skills] wp3: ignoring worker_pin 'agy' — must be 'hard' or 'hint' (name the worker itself in worker:)"],
    );
  });

  it('WP4: `worker_pin: hard` with no `worker:` warns and drops — a hard pin names nothing', async () => {
    await createTempSkill(tempDir, 'wp4', md('worker_pin: hard'));
    const skill = await loadSkill('wp4');
    assert.equal(skill.frontmatter.worker_pin, undefined);
    assert.deepEqual(warns, ['[skills] wp4: ignoring worker_pin: hard — it needs a worker: to pin']);
  });

  it('WP5: no worker_pin at all leaves the key ABSENT from the frontmatter object', async () => {
    await createTempSkill(tempDir, 'wp5', md('worker: agy'));
    const skill = await loadSkill('wp5');
    assert.equal('worker_pin' in skill.frontmatter, false);
  });

  it('WP6: serializeSkillMd round-trips a hard pin through disk', async () => {
    const content = serializeSkillMd({ worker: 'agy', worker_pin: 'hard' }, 'p');
    await createTempSkill(tempDir, 'wp6', content);
    const skill = await loadSkill('wp6');
    assert.equal(skill.frontmatter.worker_pin, 'hard');
    assert.equal(skill.frontmatter.worker, 'agy');
  });
});
