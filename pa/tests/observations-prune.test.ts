import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { appendObservation, AWARENESS_WINDOW_MS } from '../src/lib/observations.js';
import { validateRegistry } from '../src/lib/maintenance/policy.js';
import { observationsPruneJob } from '../src/lib/maintenance/jobs/observations-prune.js';

describe('observationsPruneJob', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('the job folds an expired line and reports touched', async () => {
    const now = Date.now();
    const oldTs = new Date(now - AWARENESS_WINDOW_MS - 60_000).toISOString();
    await appendObservation('claude@demo-repo#1', {
      source: 'hook',
      provider: 'claude',
      session: 'claude@demo-repo#1',
      bus: 'claude@demo-repo#1',
      paths: ['pa/src/lib/observations.ts'],
      ts: oldTs,
    });

    const result = await observationsPruneJob.run({ now, everyMs: 300_000 });
    assert.ok(result.touched >= 1, 'expected at least one folded/deleted item');
    assert.ok((result.detail as { folded: number }).folded >= 1);
  });

  it('the job returns touched 0 on an absent directory', async () => {
    // Fresh temp PA_HOME has no observations/ dir created yet.
    const now = Date.now();
    const result = await observationsPruneJob.run({ now, everyMs: 300_000 });
    assert.equal(result.touched, 0);
  });

  it('the job validates against policy.ts', () => {
    assert.doesNotThrow(() => validateRegistry([observationsPruneJob]));
  });

  it('a target match that accepted any filename would be refused (KNOWN-BAD witness)', () => {
    assert.equal(observationsPruneJob.targets[0].match.test('secrets.env'), false);
  });
});
