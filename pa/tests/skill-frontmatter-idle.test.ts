import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempSkill, createTempDraft, createTempConfig, cleanup } from './helpers.js';
import { loadSkill } from '../src/skills.js';
import { serializeSkillMd, computeFingerprint } from '../src/drafts.js';
import { applyFix } from '../src/validator.js';
import { parseIdle, loadConfig } from '../src/config.js';
import { readFile } from 'fs/promises';
import { join } from 'path';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('loadSkill idle frontmatter', () => {
  it('keeps run_when idle, idle_deadline_hours and holds, and omits all three keys when undeclared', async () => {
    await createTempSkill(tempDir, 'gated', [
      '---',
      'cron: "*/5 * * * *"',
      'run_when: idle',
      'idle_deadline_hours: 3',
      'holds:',
      '  - "projects/x"',
      '---',
      '',
      'Body.',
    ].join('\n'));
    const gated = await loadSkill('gated');
    assert.equal(gated.frontmatter.run_when, 'idle');
    assert.equal(gated.frontmatter.idle_deadline_hours, 3);
    assert.deepEqual(gated.frontmatter.holds, ['projects/x']);

    await createTempSkill(tempDir, 'ungated', ['---', 'cron: "*/5 * * * *"', '---', '', 'Body.'].join('\n'));
    const ungated = await loadSkill('ungated');
    assert.ok(!('run_when' in ungated.frontmatter));
    assert.ok(!('idle_deadline_hours' in ungated.frontmatter));
    assert.ok(!('holds' in ungated.frontmatter));
  });

  it("drops run_when 'sometimes', idle_deadline_hours 0 / 25 / 'x', and wraps a string holds", async () => {
    await createTempSkill(tempDir, 'bad-run-when', ['---', 'run_when: sometimes', '---', '', 'Body.'].join('\n'));
    const s1 = await loadSkill('bad-run-when');
    assert.ok(!('run_when' in s1.frontmatter));

    for (const [name, val] of [['zero', 0], ['toobig', 25], ['nan', 'x']] as const) {
      await createTempSkill(tempDir, `bad-hours-${name}`, ['---', `idle_deadline_hours: ${val}`, '---', '', 'Body.'].join('\n'));
      const s = await loadSkill(`bad-hours-${name}`);
      assert.ok(!('idle_deadline_hours' in s.frontmatter), name);
    }

    await createTempSkill(tempDir, 'string-holds', ['---', 'holds: "projects/x"', '---', '', 'Body.'].join('\n'));
    const s2 = await loadSkill('string-holds');
    assert.deepEqual(s2.frontmatter.holds, ['projects/x']);
  });

  it('serializeSkillMd round-trips run_when, idle_deadline_hours, holds, worker_args, exclusive_resource, cost_tier off_peak, description and worktree_cwd', async () => {
    await createTempSkill(tempDir, 'full', [
      '---',
      'run_when: idle',
      'idle_deadline_hours: 4',
      'holds:',
      '  - "a/b"',
      '  - "c/d"',
      'worker_args:',
      '  - "--flag"',
      'exclusive_resource: git-workflow',
      'cost_tier: off_peak',
      'description: "a skill"',
      'worktree_cwd: true',
      'operator_output: true',
      'operator_output_receipts: never',
      '---',
      '',
      'Body.',
    ].join('\n'));
    const skill = await loadSkill('full');
    const serialized = serializeSkillMd(skill.frontmatter, skill.prompt);
    assert.match(serialized, /run_when: idle/);
    assert.match(serialized, /idle_deadline_hours: 4/);
    assert.match(serialized, /holds:/);
    assert.match(serialized, /- a\/b/);
    assert.match(serialized, /worker_args:/);
    assert.match(serialized, /exclusive_resource: git-workflow/);
    assert.match(serialized, /cost_tier: off_peak/);
    assert.match(serialized, /description: a skill/);
    assert.match(serialized, /worktree_cwd: true/);
    assert.equal(skill.frontmatter.operator_output, true, 'operator_output parses');
    assert.equal(skill.frontmatter.operator_output_receipts, 'never', 'operator_output_receipts parses (card-noise Fix A)');
    assert.match(serialized, /operator_output_receipts: never/, 'operator_output_receipts must survive serialization (drafts.ts) — a missing line silently strips it on the self-improver in-place fix');
  });

  it("drops a garbage operator_output_receipts value with a warning (only 'never' is a declaration)", async () => {
    await createTempSkill(tempDir, 'bad-receipts', [
      '---',
      'operator_output: true',
      'operator_output_receipts: always',
      '---',
      '',
      'Body.',
    ].join('\n'));
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map((a) => String(a)).join(' ')); };
    let skill;
    try {
      skill = await loadSkill('bad-receipts');
    } finally {
      console.warn = origWarn;
    }
    assert.ok(!('operator_output_receipts' in skill.frontmatter), 'a garbage value parses NO receipt declaration');
    assert.ok(warnings.some((w) => w.includes('bad-receipts') && w.includes('operator_output_receipts')),
      `expected a warning for the dropped value, got: ${JSON.stringify(warnings)}`);
  });

  it('serializeSkillMd round-trips inbox_delivery (unified-routing-brain WP-0G, G4)', async () => {
    await createTempSkill(tempDir, 'inbox-flagged', [
      '---',
      'inbox_delivery: true',
      '---',
      '',
      'Body.',
    ].join('\n'));
    const skill = await loadSkill('inbox-flagged');
    assert.equal(skill.frontmatter.inbox_delivery, true);

    const serialized = serializeSkillMd(skill.frontmatter, skill.prompt);
    assert.match(serialized, /inbox_delivery: true/);

    await createTempSkill(tempDir, 'inbox-flagged-reloaded', serialized);
    const reloaded = await loadSkill('inbox-flagged-reloaded');
    assert.equal(reloaded.frontmatter.inbox_delivery, true,
      'inbox_delivery must survive a serialize -> loadSkill round-trip (self-improver applyFix relies on this)');
  });

  it('applyFix keeps run_when, holds and worker_args on the target skill', async () => {
    await createTempSkill(tempDir, 'target', [
      '---',
      'run_when: idle',
      'holds:',
      '  - "a/b"',
      'worker_args:',
      '  - "--flag"',
      '---',
      '',
      'Old body.',
    ].join('\n'));
    await createTempDraft(tempDir, 'target-fix', 'New body.', {
      proposed_at: new Date().toISOString(),
      reason: 'test',
      source_turns: [],
      status: 'pending',
      fingerprint: computeFingerprint('x', 'New body.'),
      source_type: 'failure',
      target_skill: 'target',
    });
    await applyFix({
      name: 'target-fix',
      reason: 'test',
      source_message_ids: [],
      frontmatter: {},
      prompt: 'New body.',
      target_skill: 'target',
    });
    const raw = await readFile(join(tempDir, 'skills', 'target', 'skill.md'), 'utf8');
    assert.match(raw, /run_when: idle/);
    assert.match(raw, /holds:/);
    assert.match(raw, /worker_args:/);
    assert.match(raw, /New body\./);
  });

  it('parseIdle keeps valid fields, drops out-of-range ones with a warn, ignores a non-mapping, and loadConfig exposes config.idle', async () => {
    assert.deepEqual(parseIdle(undefined), undefined);
    assert.deepEqual(parseIdle('nope'), undefined);
    assert.deepEqual(parseIdle({ idle_after_minutes: 45, deadline_hours: 4, input_source: 'off' }), {
      idle_after_minutes: 45,
      deadline_hours: 4,
      input_source: 'off',
    });
    assert.deepEqual(parseIdle({ idle_after_minutes: 1 }), undefined);
    assert.deepEqual(parseIdle({ deadline_hours: 999 }), undefined);
    assert.deepEqual(parseIdle({ input_source: 'weird' }), undefined);

    await createTempConfig(tempDir, [{ name: 'w', command: 'echo', args: ['x'], check: 'echo ok', priority: 1 }], { idle: { idle_after_minutes: 20 } });
    const cfg = await loadConfig();
    assert.equal(cfg.idle?.idle_after_minutes, 20);
  });
});
