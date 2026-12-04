import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSystemicRcaPrompt,
  parseSystemicRcaResponse,
  analyzeSystemicFailures,
} from '../src/failure-analyzer.js';
import type { CensusFamily } from '../src/lib/alert-census.js';
import type { RunOptions } from '../src/types.js';

// ---------------------------------------------------------------------------
// Systemic-failure RCA (2026-09-28, the systemic-failure spec §3.7).
// ---------------------------------------------------------------------------

function makeFamily(overrides: Partial<CensusFamily> = {}): CensusFamily {
  return {
    family: 'sys-voice-route-unpicked',
    subjectSample: 'sys-voice-route-unpicked',
    sent: 0,
    suppressed: 0,
    other: 0,
    firstSeen: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    lastSeen: new Date().toISOString(),
    ownerKind: 'subsystem',
    owner: 'voice-inbox-fallback',
    distinctBodies: 1,
    classification: 'systemic',
    source: 'detector',
    majorRule: 'reroute-without-worker',
    count: 5,
    evidence: [
      { kind: 'ledger-event', ref: 'evt-1', at: '2026-09-28T02:00:00.000Z', excerpt: 'no live worker process' },
      { kind: 'ledger-task', ref: 'vi-1111', at: '2026-09-28T02:05:00.000Z', excerpt: 'rerouted without pickup' },
    ],
    ...overrides,
  };
}

function fakeRunner(output: string, success = true): typeof import('../src/workers.js').runWithFailover {
  return (async (_prompt: string, _opts: RunOptions) => ({
    result: { success, output, error: success ? undefined : output, exitCode: success ? 0 : 1 },
    worker: 'fake',
  })) as unknown as typeof import('../src/workers.js').runWithFailover;
}

describe('buildSystemicRcaPrompt', () => {
  it('includes evidence and complaint texts but no chat ids', () => {
    const family = makeFamily({
      complaintClusters: [
        {
          key: 'conv-1', disposition: 'open', openReason: 'stuck',
          firstComplaintAt: '2026-09-27T00:00:00.000Z', lastComplaintAt: '2026-09-27T01:00:00.000Z',
          firstEverComplaintAt: '2026-09-20T00:00:00.000Z', threads: 2,
          complaintIds: ['vi-aaaa1111bbbb'],
          complaints: [{ taskId: 'vi-aaaa1111bbbb', state: 'awaiting_input', createdAt: '2026-09-27T00:00:00.000Z', text: 'still stuck, please help', answer: null }],
        },
      ],
    });
    const prompt = buildSystemicRcaPrompt([family], 24);

    assert.match(prompt, /sys-voice-route-unpicked/);
    assert.match(prompt, /no live worker process/);
    assert.match(prompt, /still stuck, please help/);
    assert.match(prompt, /Open complaint cluster 1: 2 thread\(s\)/);
    assert.doesNotMatch(prompt, /-100\d{6,}/, 'must never render a raw telegram chat id');
    assert.match(prompt, /Respond with ONLY a JSON array/);
    assert.match(prompt, /in the last 24 hours/);
  });

  it('omits the Stats line when a family has no stats', () => {
    const prompt = buildSystemicRcaPrompt([makeFamily()], 24);
    assert.doesNotMatch(prompt, /^Stats:/m);
  });

  it('renders a Stats line when present', () => {
    const prompt = buildSystemicRcaPrompt([makeFamily({ stats: { subjects: 3 } })], 24);
    assert.match(prompt, /Stats: subjects=3/);
  });
});

describe('parseSystemicRcaResponse', () => {
  const known = new Set(['sys-voice-route-unpicked', 'sys-router-fail-open']);

  it('keeps known families and drops malformed rows', () => {
    const raw = JSON.stringify([
      { family: 'sys-voice-route-unpicked', diagnosis: 'a worker never picked up the route', confidence: 0.9, fix_class: 'code', code_target: 'pa/src/worker-exec.ts' },
      { family: 'unknown-family', diagnosis: 'x', confidence: 0.5, fix_class: 'code', code_target: null },
      { family: 'sys-router-fail-open', diagnosis: '', confidence: 0.5, fix_class: 'code', code_target: null }, // empty diagnosis dropped
      'not an object',
    ]);
    const rows = parseSystemicRcaResponse(raw, known);
    assert.equal(rows.size, 1);
    assert.ok(rows.has('sys-voice-route-unpicked'));
    assert.equal(rows.get('sys-voice-route-unpicked')!.diagnosis, 'a worker never picked up the route');
  });

  it('nulls an unsafe code_target', () => {
    const raw = JSON.stringify([
      { family: 'sys-voice-route-unpicked', diagnosis: 'diag', confidence: 0.5, fix_class: 'code', code_target: '../../etc/passwd' },
    ]);
    const rows = parseSystemicRcaResponse(raw, known);
    assert.equal(rows.get('sys-voice-route-unpicked')!.code_target, null);
  });

  it('defaults an invalid fix_class to unknown and clamps confidence to [0,1]', () => {
    const raw = JSON.stringify([
      { family: 'sys-voice-route-unpicked', diagnosis: 'diag', confidence: 5, fix_class: 'bogus', code_target: null },
    ]);
    const rows = parseSystemicRcaResponse(raw, known);
    const row = rows.get('sys-voice-route-unpicked')!;
    assert.equal(row.fix_class, 'unknown');
    assert.equal(row.confidence, 1);
  });

  it('first row per family wins on duplicates', () => {
    const raw = JSON.stringify([
      { family: 'sys-voice-route-unpicked', diagnosis: 'first', confidence: 0.5, fix_class: 'code', code_target: null },
      { family: 'sys-voice-route-unpicked', diagnosis: 'second', confidence: 0.9, fix_class: 'operator', code_target: null },
    ]);
    const rows = parseSystemicRcaResponse(raw, known);
    assert.equal(rows.get('sys-voice-route-unpicked')!.diagnosis, 'first');
  });

  it('returns an empty map for unparseable or non-array JSON, never throws', () => {
    assert.equal(parseSystemicRcaResponse('not json', known).size, 0);
    assert.equal(parseSystemicRcaResponse('{}', known).size, 0);
    assert.equal(parseSystemicRcaResponse('', known).size, 0);
  });
});

describe('analyzeSystemicFailures', () => {
  it('skips the runner when nothing is systemic', async () => {
    let called = false;
    const runner = (async () => { called = true; return { result: { success: true, output: '[]', exitCode: 0 }, worker: 'x' }; }) as unknown as typeof import('../src/workers.js').runWithFailover;
    const result = await analyzeSystemicFailures([], 24, runner);
    assert.equal(result.status, 'skipped-nothing-systemic');
    assert.equal(result.rows.size, 0);
    assert.deepEqual(result.capped, []);
    assert.equal(called, false, 'the runner must never be called for an empty family list');
  });

  it('returns failed status when the runner fails', async () => {
    const runner = fakeRunner('boom', false);
    const result = await analyzeSystemicFailures([makeFamily()], 24, runner);
    assert.equal(result.status, 'failed');
    assert.equal(result.rows.size, 0);
    assert.match(result.error!, /boom/);
  });

  it('returns failed status with "unparseable RCA response" when the output is not a JSON array', async () => {
    const runner = fakeRunner('not json at all');
    const result = await analyzeSystemicFailures([makeFamily()], 24, runner);
    assert.equal(result.status, 'failed');
    assert.equal(result.error, 'unparseable RCA response');
  });

  it('caps the prompt at 12 families', async () => {
    const families = Array.from({ length: 15 }, (_, i) => makeFamily({ family: `sys-family-${i}`, count: 15 - i }));
    let promptSeen = '';
    const runner = (async (prompt: string) => { promptSeen = prompt; return { result: { success: true, output: '[]', exitCode: 0 }, worker: 'x' }; }) as unknown as typeof import('../src/workers.js').runWithFailover;

    const result = await analyzeSystemicFailures(families, 24, runner);
    assert.equal(result.capped.length, 3);
    assert.deepEqual(result.capped, ['sys-family-12', 'sys-family-13', 'sys-family-14']);
    for (const f of families.slice(0, 12)) assert.match(promptSeen, new RegExp(f.family));
    for (const f of families.slice(12)) assert.doesNotMatch(promptSeen, new RegExp(`### ${f.family}`));
  });

  it('parses a successful runner response into rows', async () => {
    const family = makeFamily();
    const runner = fakeRunner(JSON.stringify([
      { family: family.family, diagnosis: 'root cause found', confidence: 0.7, fix_class: 'code', code_target: 'pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts' },
    ]));
    const result = await analyzeSystemicFailures([family], 24, runner);
    assert.equal(result.status, 'ok');
    assert.equal(result.rows.get(family.family)!.diagnosis, 'root cause found');
  });
});
