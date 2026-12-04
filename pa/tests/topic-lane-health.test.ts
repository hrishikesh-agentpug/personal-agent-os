import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import {
  readTopicLaneHealth,
  activeLaneStall,
  markTopicLaneStalled,
  clearTopicLaneStall,
  topicLaneHealthPath,
  _resetTopicLaneHealthForTest,
  TOPIC_LANE_HEALTH_FILENAME,
  LANE_HEALTH_PRUNE_MS,
} from '../src/lib/topic-lane-health.js';

const K1 = '-1001234567890_5001';
const K2 = '-1001234567890_5002';

async function readRawFile(dir: string): Promise<any> {
  const raw = await readFile(join(dir, TOPIC_LANE_HEALTH_FILENAME), 'utf8');
  return JSON.parse(raw);
}

describe('topic-lane-health', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    _resetTopicLaneHealthForTest();
  });

  afterEach(async () => {
    _resetTopicLaneHealthForTest();
    await cleanup(dir);
  });

  it('H1: marks a lane and the parsed file deep-equals the expected shape', async () => {
    const at = new Date('2026-09-27T10:00:00.000Z');
    await markTopicLaneStalled(K1, { stage: 'attachment:download', updateId: 42, at });
    const data = await readRawFile(dir);
    assert.deepEqual(data, {
      version: 1,
      lanes: {
        [K1]: {
          stalledAt: at.toISOString(),
          stage: 'attachment:download',
          updateId: 42,
          abandonments: 1,
        },
      },
    });
  });

  it('H2: a second mark of the same key increments abandonments and replaces fields', async () => {
    const at1 = new Date('2026-09-27T10:00:00.000Z');
    const at2 = new Date('2026-09-27T10:05:00.000Z');
    await markTopicLaneStalled(K1, { stage: 'attachment:download', updateId: 42, at: at1 });
    await markTopicLaneStalled(K1, { stage: 'dispatch', updateId: 43, at: at2 });
    const data = await readRawFile(dir);
    assert.deepEqual(data.lanes[K1], {
      stalledAt: at2.toISOString(),
      stage: 'dispatch',
      updateId: 43,
      abandonments: 2,
    });
  });

  it('H3: clearing k1 removes it and leaves k2 intact', async () => {
    await markTopicLaneStalled(K1, { stage: 'attachment:download', updateId: 1 });
    await markTopicLaneStalled(K2, { stage: 'dispatch', updateId: 2 });
    await clearTopicLaneStall(K1);
    const data = await readRawFile(dir);
    assert.equal(Object.prototype.hasOwnProperty.call(data.lanes, K1), false);
    assert.ok(data.lanes[K2]);
  });

  it('H4: clear on a missing file never creates one', async () => {
    await clearTopicLaneStall(K1);
    assert.equal(existsSync(join(dir, TOPIC_LANE_HEALTH_FILENAME)), false);
  });

  it('H5: FIFO ordering — mark-then-clear leaves the key absent, clear-then-mark leaves it present', async () => {
    await Promise.all([
      markTopicLaneStalled(K1, { stage: 'attachment:download', updateId: 1 }),
      clearTopicLaneStall(K1),
    ]);
    let data = await readRawFile(dir);
    assert.equal(Object.prototype.hasOwnProperty.call(data.lanes, K1), false);

    _resetTopicLaneHealthForTest();
    await clearTopicLaneStall(K2);
    await Promise.all([
      clearTopicLaneStall(K2),
      markTopicLaneStalled(K2, { stage: 'attachment:download', updateId: 1 }),
    ]);
    data = await readRawFile(dir);
    assert.equal(data.lanes[K2].abandonments, 1);
  });

  it('H6: tolerant read — missing file, corrupt file (with one warn), dropped/defaulted entries', async () => {
    // Missing file.
    let health = readTopicLaneHealth();
    assert.deepEqual(health, { version: 1, lanes: {} });

    // Corrupt file.
    const path = join(dir, TOPIC_LANE_HEALTH_FILENAME);
    await writeFile(path, '{not json', 'utf8');
    health = readTopicLaneHealth();
    assert.deepEqual(health, { version: 1, lanes: {} });
    await flushLog();
    const raw = await readFile(join(dir, 'app.log.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const warnRows = lines.filter(
      (l) => l.module === 'topic-lane-health' && l.message === 'topic lane health file unreadable; treating as empty',
    );
    assert.equal(warnRows.length, 1, `expected exactly one warn row, got: ${JSON.stringify(lines)}`);

    // An entry without a parseable stalledAt is dropped; missing abandonments reads as 1.
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        lanes: {
          bad: { stalledAt: 'not-a-date', stage: 'x', updateId: 1 },
          [K1]: { stalledAt: '2026-09-27T10:00:00.000Z', stage: 'dispatch', updateId: 5 },
        },
      }),
      'utf8',
    );
    health = readTopicLaneHealth();
    assert.equal(Object.prototype.hasOwnProperty.call(health.lanes, 'bad'), false);
    assert.deepEqual(health.lanes[K1], {
      stalledAt: '2026-09-27T10:00:00.000Z',
      stage: 'dispatch',
      updateId: 5,
      abandonments: 1,
    });

    // §3.1: a non-object top-level value (not just malformed JSON) is also
    // "unreadable/corrupt" and must log the same ONE warn. H6's other cases
    // never exercised this branch; added per advisor review during WP-A1.
    await writeFile(path, JSON.stringify(null), 'utf8');
    health = readTopicLaneHealth();
    assert.deepEqual(health, { version: 1, lanes: {} });
    await flushLog();
    const raw2 = await readFile(join(dir, 'app.log.jsonl'), 'utf8');
    const lines2 = raw2.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const nullWarnRows = lines2.filter(
      (l) => l.module === 'topic-lane-health' && l.message === 'topic lane health file unreadable; treating as empty',
    );
    assert.ok(nullWarnRows.length >= 1, `expected a warn row for a null top-level body, got: ${JSON.stringify(lines2)}`);
  });

  it('H7: activeLaneStall — strict age comparison, zero hold, unknown key', () => {
    const stalledAt = new Date('2026-09-27T10:00:00.000Z').toISOString();
    const health = { version: 1 as const, lanes: { [K1]: { stalledAt, stage: 'dispatch', updateId: 1, abandonments: 1 } } };
    const stalledMs = new Date(stalledAt).getTime();
    const holdMs = 1000;

    // age = hold - 1ms -> the entry
    assert.ok(activeLaneStall(health, K1, stalledMs + holdMs - 1, holdMs));
    // age = hold -> undefined (strict)
    assert.equal(activeLaneStall(health, K1, stalledMs + holdMs, holdMs), undefined);
    // holdMs 0 -> undefined
    assert.equal(activeLaneStall(health, K1, stalledMs + 1, 0), undefined);
    // unknown key -> undefined
    assert.equal(activeLaneStall(health, K2, stalledMs + 1, holdMs), undefined);
  });

  it('H8: prune drops entries older than 24h on a mark of a different key', async () => {
    const old = new Date(Date.now() - LANE_HEALTH_PRUNE_MS - 60_000);
    await markTopicLaneStalled(K1, { stage: 'dispatch', updateId: 1, at: old });
    await markTopicLaneStalled(K2, { stage: 'dispatch', updateId: 2 });
    const data = await readRawFile(dir);
    assert.equal(Object.prototype.hasOwnProperty.call(data.lanes, K1), false);
    assert.ok(data.lanes[K2]);
  });

  it('H9: a mark never rejects even when the write target is unwritable (orchestrator-directed construction, 2026-09-27)', async () => {
    // ORCHESTRATOR DEVIATION from §3.1/§4.1's H9 construction text: rather than
    // pointing PA_HOME itself at a path whose parent is a regular file (which
    // would ALSO break the module's own warn log — log.ts resolves its file
    // under the SAME PA_HOME at enqueue time, so the warn row would be dropped
    // to console only, never landing in app.log.jsonl — see WP-A1 report,
    // 2026-09-27), PA_HOME stays a valid, writable temp home. Instead a
    // DIRECTORY is created at topicLaneHealthPath() itself, so
    // writeJsonAtomic's rename onto that path fails (EPERM/EISDIR,
    // renameWithRetry exhausts ~5 retries) while every other write under this
    // PA_HOME — including the warn log itself — keeps working normally.
    await mkdir(topicLaneHealthPath(), { recursive: true });
    await assert.doesNotReject(markTopicLaneStalled(K1, { stage: 'dispatch', updateId: 1 }));
    await flushLog();
    const raw = await readFile(join(dir, 'app.log.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const warnRows = lines.filter(
      (l) => l.module === 'topic-lane-health' && l.message === 'topic lane health write failed',
    );
    assert.ok(warnRows.length >= 1, `expected a write-failed warn row, got: ${JSON.stringify(lines)}`);
  });

  it('topicLaneHealthPath() joins paHome() and the filename, evaluated per call', async () => {
    const p1 = topicLaneHealthPath();
    assert.equal(p1, join(dir, TOPIC_LANE_HEALTH_FILENAME));
  });
});
