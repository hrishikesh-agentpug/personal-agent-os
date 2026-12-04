// Backlog P2 (2026-10-16): `pa run --worker claude commit -- <paths>` failed with
// "Skill '--worker' not found" — bin/pa.ts took args[1] blindly as the skill name.
// The three worker-scoped flags (--worker/--prompt-args/--session) must be accepted
// in ANY position before the `--` separator; the skill name is the FIRST POSITIONAL
// token, not blindly args[1]. Pure unit tests over parseRunCliArgs + a source pin
// guarding the bin wiring (tests compile to dist/tests — source pins resolve .ts
// via __dirname, matching run-exit-code.test.ts's convention).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { parseRunCliArgs } from '../src/commands/run.js';

describe('parseRunCliArgs (backlog P2 — worker flag before skill name)', () => {
  it('T1: --worker before the skill name parses to skill=commit, worker=claude (the filed failing invocation)', () => {
    const parsed = parseRunCliArgs(['run', '--worker', 'claude', 'commit', '--', 'pa/src/a.ts', 'pa/src/b.ts']);
    assert.equal(parsed.skillName, 'commit');
    assert.equal(parsed.preferredWorker, 'claude');
    assert.deepEqual(parsed.extraArgs, ['pa/src/a.ts', 'pa/src/b.ts']);
  });

  it('T2: --worker after the skill name (the previously-working position) still parses', () => {
    const parsed = parseRunCliArgs(['run', 'commit', '--worker', 'claude', '--', 'pa/src/a.ts']);
    assert.equal(parsed.skillName, 'commit');
    assert.equal(parsed.preferredWorker, 'claude');
    assert.deepEqual(parsed.extraArgs, ['pa/src/a.ts']);
  });

  it('T3: tokens after -- are extraArgs verbatim — --worker after the separator is a path, never a flag', () => {
    const parsed = parseRunCliArgs(['run', 'commit', '--', '--worker', 'claude']);
    assert.equal(parsed.skillName, 'commit');
    assert.equal(parsed.preferredWorker, undefined);
    assert.deepEqual(parsed.extraArgs, ['--worker', 'claude']);
  });

  it('T4: all three worker-scoped flags parse in any pre-— position', () => {
    const parsed = parseRunCliArgs([
      'run', '--session', 's1', '--prompt-args', 'do the thing', 'myskill', '--worker', 'zclaude', '--', 'x',
    ]);
    assert.equal(parsed.skillName, 'myskill');
    assert.equal(parsed.preferredWorker, 'zclaude');
    assert.equal(parsed.promptArgs, 'do the thing');
    assert.equal(parsed.sessionLabel, 's1');
    assert.deepEqual(parsed.extraArgs, ['x']);
  });

  it('T5: no -- separator means empty extraArgs', () => {
    const parsed = parseRunCliArgs(['run', '--worker', 'claude', 'commit']);
    assert.equal(parsed.skillName, 'commit');
    assert.deepEqual(parsed.extraArgs, []);
  });

  it('T6: a known flag with no value before end-of-args is a usage error', () => {
    const parsed = parseRunCliArgs(['run', 'commit', '--worker']);
    assert.ok(parsed.usageError, 'missing --worker value must set usageError');
    assert.equal(parsed.preferredWorker, undefined);
  });

  it('T7: a known flag immediately before the -- separator is a usage error (the separator is not a value)', () => {
    const parsed = parseRunCliArgs(['run', 'commit', '--worker', '--', 'x']);
    assert.ok(parsed.usageError, '--worker followed by -- must set usageError, not consume the separator');
  });

  it('T8: bare `pa run` leaves skillName undefined (runCommand still throws its own Usage)', () => {
    const parsed = parseRunCliArgs(['run']);
    assert.equal(parsed.skillName, undefined);
    assert.equal(parsed.usageError, undefined);
  });

  it('T9 source pin: bin/pa.ts case \'run\' wires parseRunCliArgs and exits 2 on its usageError', async () => {
    const src = await readFile(join(__dirname, '..', '..', 'bin', 'pa.ts'), 'utf8');
    const caseStart = src.indexOf("case 'run':");
    assert.ok(caseStart !== -1, "bin/pa.ts must keep a `case 'run':` dispatch");
    const caseEnd = src.indexOf("case 'list':", caseStart);
    const block = src.slice(caseStart, caseEnd);
    assert.ok(
      block.includes('parseRunCliArgs(args)'),
      "case 'run' must derive its fields from parseRunCliArgs(args) — blind args[1] skill-name extraction must not return",
    );
    assert.ok(
      block.includes('usageError'),
      "case 'run' must honor parseRunCliArgs's usageError with the usage line + exit 2",
    );
    assert.ok(
      !block.includes('const skillName = args[1]'),
      'the blind args[1] skill-name extraction is the bug — it must not survive',
    );
    assert.ok(
      src.includes('import { parseRunCliArgs } from'),
      'bin/pa.ts must import parseRunCliArgs (separate line — run-exit-code T6 pins the runCommand import string)',
    );
  });
});
