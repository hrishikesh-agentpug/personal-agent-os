import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { appendOrphanRecord } from '../src/lib/orphan-ledger.js';
import { validateRegistry } from '../src/lib/maintenance/policy.js';
import { orphanLedgerPruneJob } from '../src/lib/maintenance/jobs/orphan-ledger-prune.js';

const DAY_MS = 86_400_000;

describe('orphanLedgerPruneJob', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('drops a 91-day line and keeps a fresh one via job.run', async () => {
    const now = Date.now();
    await appendOrphanRecord({
      ts: new Date(now - 91 * DAY_MS).toISOString(),
      paths: ['pa/src/lib/old-file.ts'],
      owner_session: 's-old',
      owner_topic: null,
      source: 'dispatch-close',
      released_at: null,
      kind: 'dispatch-close',
    });
    await appendOrphanRecord({
      ts: new Date(now - 1 * DAY_MS).toISOString(),
      paths: ['pa/src/lib/fresh-file.ts'],
      owner_session: 's-fresh',
      owner_topic: null,
      source: 'dispatch-close',
      released_at: null,
      kind: 'dispatch-close',
    });

    const result = await orphanLedgerPruneJob.run({ now, everyMs: DAY_MS });
    assert.equal(result.touched, 1);
    assert.equal((result.detail as { kept: number }).kept, 1);
    assert.equal((result.detail as { dropped: number }).dropped, 1);
  });

  it('absent ledger is touched 0', async () => {
    const now = Date.now();
    const result = await orphanLedgerPruneJob.run({ now, everyMs: DAY_MS });
    assert.equal(result.touched, 0);
  });

  it('validates against policy.ts', () => {
    assert.doesNotThrow(() => validateRegistry([orphanLedgerPruneJob]));
  });
});
