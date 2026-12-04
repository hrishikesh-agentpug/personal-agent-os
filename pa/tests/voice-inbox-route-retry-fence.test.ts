import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { repoRootFromModule } from '../src/lib/git-root.js';

/**
 * Tripwire for the FROZEN/DEAD routed_to writer `returnVoiceTaskForRouting`
 * (SPEC §3.9.6, operator ruling 2026-11-27, option a): the function keeps its
 * definition but must have NO production caller. Its caller was the excised
 * telegram bot tree; a revival could place an unrouted task onto a bare
 * operator-grammar key with no ownership check, so any caller must add the
 * `topicOwnershipAllows` backstop first — this test fails until it does.
 * `root-callers.json` is not .ts, so it is naturally outside the walk.
 */

const FROZEN_MESSAGE =
  'returnVoiceTaskForRouting is frozen (SPEC §3.9.6, ruling 2026-11-27): add the topicOwnershipAllows backstop before giving it a caller';
const DEFINITION_REL = 'pa/src/lib/voice-inbox-route-retry.ts';

describe('voice-inbox-route-retry fence', () => {
  it('returnVoiceTaskForRouting appears in no src file outside its own definition', async () => {
    const repoRoot = await repoRootFromModule(__filename);
    const srcDir = join(repoRoot, 'pa', 'src');
    const entries = readdirSync(srcDir, { recursive: true });
    const tsFiles = entries.filter((e): e is string => typeof e === 'string' && e.endsWith('.ts'));

    const offenders: string[] = [];
    let sawDefinition = false;
    for (const rel of tsFiles) {
      const relPosix = rel.split(sep).join('/');
      const repoRel = `pa/src/${relPosix}`;
      if (repoRel === DEFINITION_REL) sawDefinition = true;
      const text = readFileSync(join(srcDir, rel), 'utf8');
      if (new RegExp('\\breturnVoiceTaskForRouting\\b').test(text) && repoRel !== DEFINITION_REL) {
        offenders.push(repoRel);
      }
    }

    // The walk must actually have seen the definition file — a wrong srcDir
    // would otherwise make this test vacuously pass.
    assert.ok(
      sawDefinition,
      `fence walked ${tsFiles.length} .ts files under ${srcDir} but never saw ${DEFINITION_REL} — the walk itself is broken`
    );

    assert.deepEqual(
      offenders.sort(),
      [],
      `${FROZEN_MESSAGE}\noffending files:\n${offenders
        .sort()
        .map((f) => `  - ${f}`)
        .join('\n')}`
    );
  });
});
