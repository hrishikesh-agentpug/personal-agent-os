import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempSkill, cleanup } from './helpers.js';
import { loadSkill, parseFrontmatter, interpolateBody } from '../src/skills.js';
import { serializeSkillMd } from '../src/drafts.js';
import { integrationsDir } from '../src/paths.js';
import { toPosixPath } from '../src/lib/integrations/names.js';

// Phase-5 integrations layer (PHASE5-SPEC §4.10): the loader's `requires`
// frontmatter field and the body-level ${PA_INTEGRATIONS} interpolation.

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  delete process.env.PA_TEST_BODY_VAR;
  await cleanup(tempDir);
});

describe('skills integration fields', () => {
  it('loadSkill keeps integration requirements and drops the rest with a warning', async () => {
    await createTempSkill(tempDir, 'req-skill', [
      '---',
      'requires:',
      '  - integration:demo',
      '  - bogus',
      '  - integration:other',
      '---',
      'Body.',
    ].join('\n'));

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    let skill;
    try {
      skill = await loadSkill('req-skill');
    } finally {
      console.warn = origWarn;
    }

    assert.deepEqual(skill.frontmatter.requires, ['integration:demo', 'integration:other']);
    assert.ok(
      warnings.some((w) => w.includes("ignoring requires entry 'bogus'")),
      `expected a warning for the dropped entry, got: ${JSON.stringify(warnings)}`,
    );
  });

  it('a skill without requires has no requires key', async () => {
    await createTempSkill(tempDir, 'plain-skill', '---\ntrigger_description: "x"\n---\nBody.');
    const skill = await loadSkill('plain-skill');
    assert.equal('requires' in skill.frontmatter, false);
  });

  it('the body interpolates ${PA_INTEGRATIONS} to the forward-slash integrations dir', async () => {
    await createTempSkill(tempDir, 'body-int', 'Body pointing at ${PA_INTEGRATIONS}/demo/src/tool.py.');
    const skill = await loadSkill('body-int');
    assert.equal(skill.prompt, `Body pointing at ${toPosixPath(integrationsDir())}/demo/src/tool.py.`);
  });

  it('the body leaves every other ${VAR} literal', async () => {
    process.env.PA_TEST_BODY_VAR = 'leak';
    await createTempSkill(tempDir, 'body-var', 'Body with ${PA_TEST_BODY_VAR} inside.');
    const skill = await loadSkill('body-var');
    assert.ok(
      skill.prompt.includes('${PA_TEST_BODY_VAR}'),
      'a body variable must stay literal — interpolateBody is NOT the generic interpolate',
    );
    assert.ok(!skill.prompt.includes('leak'), 'the env value must never leak into a prompt');
  });

  it('cmd interpolates ${PA_INTEGRATIONS}', async () => {
    await createTempSkill(tempDir, 'cmd-int', '---\ncmd: node ${PA_INTEGRATIONS}/demo/run.js\n---\nBody.');
    const skill = await loadSkill('cmd-int');
    assert.equal(skill.frontmatter.cmd, `node ${toPosixPath(integrationsDir())}/demo/run.js`);
  });

  it('serializeSkillMd round-trips requires', () => {
    const text = serializeSkillMd({ requires: ['integration:demo'] }, 'Body.');
    const { meta } = parseFrontmatter(text);
    assert.deepEqual(meta.requires, ['integration:demo']);
    assert.ok(text.includes('integration:demo'), 'requires must survive serialization (drafts.ts)');
  });

  it('interpolateBody resolves only PA_INTEGRATIONS', () => {
    const out = interpolateBody('a ${PA_INTEGRATIONS}/x b ${PA_HOME} c ${PA_TEST_BODY_VAR}');
    assert.equal(out, `a ${toPosixPath(integrationsDir())}/x b \${PA_HOME} c \${PA_TEST_BODY_VAR}`);
  });
});
