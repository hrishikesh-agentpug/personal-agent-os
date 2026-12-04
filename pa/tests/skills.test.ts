import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'os';
import { join } from 'path';
import { createTempPaHome, createTempSkill, cleanup } from './helpers.js';
import { loadSkill, listSkills, interpolate } from '../src/skills.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('loadSkill', () => {
  it('parses skill with frontmatter and body', async () => {
    await createTempSkill(tempDir, 'test-skill', [
      '---',
      'cron: "0 8 * * *"',
      'timeout: 60',
      'idle_timeout: 30',
      'on_missed: all',
      'trigger_description: "Fire on monday"',
      'description: "Sends daily reminders"',
      'inject_triggers: true',
      'secrets:',
      '  - API_KEY',
      '---',
      '',
      'Do the thing.',
    ].join('\n'));
    const skill = await loadSkill('test-skill');
    assert.equal(skill.name, 'test-skill');
    assert.equal(skill.frontmatter.cron, '0 8 * * *');
    assert.equal(skill.frontmatter.timeout, 60);
    assert.equal(skill.frontmatter.idle_timeout, 30);
    assert.equal(skill.frontmatter.on_missed, 'all');
    assert.equal(skill.frontmatter.trigger_description, 'Fire on monday');
    assert.equal(skill.frontmatter.description, 'Sends daily reminders');
    assert.equal(skill.frontmatter.inject_triggers, true);
    assert.deepEqual(skill.frontmatter.secrets, ['API_KEY']);
    assert.equal(skill.prompt, 'Do the thing.');
  });

  it('parses critical: true from frontmatter', async () => {
    await createTempSkill(tempDir, 'critical-skill', '---\ncritical: true\n---\nPrompt.');
    const skill = await loadSkill('critical-skill');
    assert.equal(skill.frontmatter.critical, true);
  });

  it('parses worker_args array from frontmatter (2026-07-12)', async () => {
    await createTempSkill(tempDir, 'wa-skill',
      '---\nworker: agy\nworker_args:\n  - "--include-directories"\n  - "C:/Users/x/.pa,D:/notes"\n---\nP.');
    const skill = await loadSkill('wa-skill');
    assert.deepEqual(skill.frontmatter.worker_args, ['--include-directories', 'C:/Users/x/.pa,D:/notes']);
  });

  it('worker_args is undefined when absent', async () => {
    await createTempSkill(tempDir, 'no-wa-skill', '---\nworker: agy\n---\nP.');
    const skill = await loadSkill('no-wa-skill');
    assert.equal(skill.frontmatter.worker_args, undefined);
  });

  it('parses worktree_cwd (AI-320): bool true, string "true", absent defaults false', async () => {
    await createTempSkill(tempDir, 'wt-on', '---\nworktree_cwd: true\n---\nP.');
    await createTempSkill(tempDir, 'wt-str', '---\nworktree_cwd: "true"\n---\nP.');
    await createTempSkill(tempDir, 'wt-off', '---\nworker: agy\n---\nP.');
    assert.equal((await loadSkill('wt-on')).frontmatter.worktree_cwd, true);
    assert.equal((await loadSkill('wt-str')).frontmatter.worktree_cwd, true);
    assert.equal((await loadSkill('wt-off')).frontmatter.worktree_cwd, false,
      'default must be off — push-family skills stay pinned to the declared checkout');
  });

  it('parses strict_output (AI-323 WP13): bool true, string "true", string "false", absent defaults false', async () => {
    await createTempSkill(tempDir, 'so-on', '---\nstrict_output: true\n---\nP.');
    await createTempSkill(tempDir, 'so-str', '---\nstrict_output: "true"\n---\nP.');
    await createTempSkill(tempDir, 'so-off', '---\nstrict_output: "false"\n---\nP.');
    await createTempSkill(tempDir, 'so-absent', '---\nworker: agy\n---\nP.');
    assert.equal((await loadSkill('so-on')).frontmatter.strict_output, true);
    assert.equal((await loadSkill('so-str')).frontmatter.strict_output, true);
    assert.equal((await loadSkill('so-off')).frontmatter.strict_output, false,
      'string "false" must parse false — the strict contract is opt-in per skill');
    assert.equal((await loadSkill('so-absent')).frontmatter.strict_output, false,
      'default OFF — skills without the flag behave byte-identically');
  });

  it('defaults critical to false when absent', async () => {
    await createTempSkill(tempDir, 'non-critical-skill', '---\ncron: "0 8 * * *"\n---\nPrompt.');
    const skill = await loadSkill('non-critical-skill');
    assert.equal(skill.frontmatter.critical, false);
  });

  it('parses skill with no frontmatter', async () => {
    await createTempSkill(tempDir, 'bare', 'Just a prompt.');
    const skill = await loadSkill('bare');
    assert.equal(skill.prompt, 'Just a prompt.');
    assert.equal(skill.frontmatter.timeout, 3600);
    assert.equal(skill.frontmatter.idle_timeout, 300);
    assert.equal(skill.frontmatter.on_missed, 'latest');
  });

  it('applies default values', async () => {
    await createTempSkill(tempDir, 'defaults', '---\n---\nPrompt.');
    const skill = await loadSkill('defaults');
    assert.equal(skill.frontmatter.timeout, 3600);
    assert.equal(skill.frontmatter.idle_timeout, 300);
    assert.equal(skill.frontmatter.on_missed, 'latest');
    assert.equal(skill.frontmatter.cron, undefined);
    assert.equal(skill.frontmatter.cwd, undefined);
    assert.equal(skill.frontmatter.secrets, undefined);
    assert.equal(skill.frontmatter.trigger_description, undefined);
    assert.equal(skill.frontmatter.inject_triggers, false);
  });

  it('resolves ~ in cwd path', async () => {
    await createTempSkill(tempDir, 'tilde', '---\ncwd: ~/projects/foo\n---\nPrompt.');
    const skill = await loadSkill('tilde');
    assert.equal(skill.frontmatter.cwd, join(homedir(), 'projects/foo'));
  });

  it('rejects path traversal (../)', async () => {
    await assert.rejects(loadSkill('../etc'), /Invalid skill name/);
  });

  it('rejects backslash in name', async () => {
    await assert.rejects(loadSkill('foo\\bar'), /Invalid skill name/);
  });

  it('rejects forward slash in name', async () => {
    await assert.rejects(loadSkill('foo/bar'), /Invalid skill name/);
  });

  it('rejects empty name', async () => {
    await assert.rejects(loadSkill(''), /Invalid skill name/);
  });

  it('handles empty body after frontmatter', async () => {
    await createTempSkill(tempDir, 'empty-body', '---\ntimeout: 10\n---\n');
    const skill = await loadSkill('empty-body');
    assert.equal(skill.prompt, '');
  });

  it('throws for nonexistent skill', async () => {
    await assert.rejects(loadSkill('nonexistent'), /not found/);
  });

  it('parses operator_output: true', async () => {
    await createTempSkill(tempDir, 'op-skill', [
      '---',
      'operator_output: true',
      '---',
      'Do the thing.',
    ].join('\n'));
    const skill = await loadSkill('op-skill');
    assert.equal(skill.frontmatter.operator_output, true);
  });

  it('parses operator_output: "true" (string form)', async () => {
    await createTempSkill(tempDir, 'op-string-skill', [
      '---',
      'operator_output: "true"',
      '---',
      'Do the thing.',
    ].join('\n'));
    const skill = await loadSkill('op-string-skill');
    assert.equal(skill.frontmatter.operator_output, true);
  });

  it('warn-drops a non-boolean operator_output value', async () => {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map((a) => String(a)).join(' ')); };
    try {
      await createTempSkill(tempDir, 'op-bad-skill', [
        '---',
        'operator_output: yes-please',
        '---',
        'Do the thing.',
      ].join('\n'));
      const skill = await loadSkill('op-bad-skill');
      assert.equal(skill.frontmatter.operator_output, undefined,
        'a garbage value must never parse as a delivery declaration');
      assert.ok(warns.some((w) => w.includes('operator_output') && w.includes('yes-please')),
        'the drop must warn, not fall back silently');
    } finally {
      console.warn = origWarn;
    }
  });

  it('parses worker field', async () => {
    await createTempSkill(tempDir, 'worker-skill', '---\nworker: agy\n---\nDo things.');
    const skill = await loadSkill('worker-skill');
    assert.equal(skill.frontmatter.worker, 'agy');
  });

  it('leaves operator_output undefined when not set', async () => {
    await createTempSkill(tempDir, 'no-op', '---\ntimeout: 10\n---\nPrompt.');
    const skill = await loadSkill('no-op');
    assert.equal(skill.frontmatter.operator_output, undefined);
  });
});

describe('loadSkill — telegram_output is retired (WP-04, no fallback)', () => {
  it('an old-style telegram_output frontmatter parses NO delivery declaration and warns', async () => {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map((a) => String(a)).join(' ')); };
    try {
      await createTempSkill(tempDir, 'legacy-tg', [
        '---',
        'telegram_output:',
        '  chat_id: "123456789"',
        '  thread_id: 5',
        '  token_secret: TELEGRAM_BOT_TOKEN',
        '---',
        'Do the thing.',
      ].join('\n'));
      const skill = await loadSkill('legacy-tg');
      assert.equal(skill.frontmatter.operator_output, undefined,
        'the retired key must NOT fall back to the new declaration');
      assert.ok(warns.some((w) => w.includes('telegram_output') && w.includes('retired')),
        'the legacy key must warn once — it delivers nothing');
    } finally {
      console.warn = origWarn;
    }
  });
});

describe('listSkills', () => {
  it('returns all valid skills', async () => {
    await createTempSkill(tempDir, 'alpha', 'Prompt A');
    await createTempSkill(tempDir, 'beta', 'Prompt B');
    const skills = await listSkills();
    assert.equal(skills.length, 2);
    const names = skills.map((s) => s.name).sort();
    assert.deepEqual(names, ['alpha', 'beta']);
  });

  it('skips non-directory entries', async () => {
    await createTempSkill(tempDir, 'valid', 'Prompt');
    // Create a file (not directory) in skills/
    const { writeFile } = await import('fs/promises');
    await writeFile(join(tempDir, 'skills', 'stray-file.txt'), 'not a skill', 'utf8');
    const skills = await listSkills();
    assert.equal(skills.length, 1);
    assert.equal(skills[0].name, 'valid');
  });

  it('returns empty for missing skills directory', async () => {
    const { rm } = await import('fs/promises');
    await rm(join(tempDir, 'skills'), { recursive: true });
    const skills = await listSkills();
    assert.deepEqual(skills, []);
  });
});

describe('interpolate — ${PA_HOME} resolution (dry-run finding B)', () => {
  // process.env.PA_HOME may be unset even for a user relying on the implicit
  // default (paHome() computes homedir()+'.pa' internally without ever writing
  // that default back to process.env). A raw process.env.PA_HOME lookup would
  // leave "${PA_HOME}" un-interpolated for that (most common) case, breaking
  // any skill using it in cwd/cmd — verified here before relying on it.

  it('resolves ${PA_HOME} via paHome() when process.env.PA_HOME is unset', () => {
    delete process.env.PA_HOME;
    // interpolate() does a plain string substitution, not a path-aware join —
    // build the expected value the same way (paHome()'s own string + the
    // literal suffix), not via path.join, which would normalize separators
    // interpolate() never touches.
    assert.equal(interpolate('${PA_HOME}/skills/reminders'), `${join(homedir(), '.pa')}/skills/reminders`);
  });

  it('resolves ${PA_HOME} via paHome() when process.env.PA_HOME is set (override)', () => {
    process.env.PA_HOME = 'C:/custom/pa-home';
    assert.equal(interpolate('${PA_HOME}/skills/reminders'), 'C:/custom/pa-home/skills/reminders');
    delete process.env.PA_HOME;
  });

  it('still interpolates other ${VAR} references via process.env (unchanged behavior)', () => {
    process.env.PA_TEST_INTERPOLATE_VAR = 'hello';
    assert.equal(interpolate('${PA_TEST_INTERPOLATE_VAR} world'), 'hello world');
    delete process.env.PA_TEST_INTERPOLATE_VAR;
  });

  it('leaves an unset non-PA_HOME var as a literal ${VAR} (unchanged behavior)', () => {
    delete process.env.PA_TEST_TOTALLY_UNSET_VAR;
    assert.equal(interpolate('${PA_TEST_TOTALLY_UNSET_VAR}'), '${PA_TEST_TOTALLY_UNSET_VAR}');
  });
});

describe('loadSkill — cwd with ${PA_HOME} interpolation (dry-run finding B)', () => {
  it('resolves a ${PA_HOME}-based cwd to the active PA_HOME, not the OS home', async () => {
    await createTempSkill(tempDir, 'pa-home-cwd', '---\ncwd: "${PA_HOME}/skills/pa-home-cwd"\n---\nPrompt.');
    const skill = await loadSkill('pa-home-cwd');
    // tempDir IS process.env.PA_HOME here (set by createTempPaHome in beforeEach).
    // Plain string substitution, not path.join — see the interpolate test above.
    assert.equal(skill.frontmatter.cwd, `${tempDir}/skills/pa-home-cwd`);
  });
});

