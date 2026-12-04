// Unified routing brain (phase C, WP-C10) - `pa route-filing`: one brain ask
// for a HOMELESS filing. Case ids RF1..RF8, byte-for-byte from PHASE-C SPEC
// §4.12.
//
// Seams only: config, the topic registry, the ledger candidates and the brain
// itself are injected, so no row reads the operator's `~/.pa` and none spawns
// `pa`. The one row that touches the filesystem (RF7/RF8) writes its payload
// into a per-test temp dir. `runQuietStdout` reroutes in-process stdout to
// stderr while the ask runs, which is exactly what RF8 pins.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveFilingPlacement,
  routeFilingCommand,
  runRouteFiling,
} from '../src/commands/route-filing.js';
import type {
  FilingPlacement,
  RouteFilingDeps,
  RouteFilingPayload,
} from '../src/commands/route-filing.js';
import type { BrainDecision, WorkItem } from '../src/lib/model-router/brain.js';
import type { ClassifiedUnionPlacement } from '../src/lib/model-router/needs-classifier.js';
import { parseTopicRegistryJson } from '../src/lib/topic-registry.js';

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'route-filing-'));
});
afterEach(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* scratch */ }
});

// ---- fixtures (SPEC §4.12 "Tests") ----

const CONV_IDS = new Set(['vi-00000000000a']);
const AREAS = new Set(['-1001234567890_5001']);

// The registry the SPEC pins. `parseTopicRegistryJson` takes the PARSED object
// (topic-registry.ts:85), so the pinned string is JSON.parse'd here - same
// bytes, the one mechanical adaptation the live signature needs.
const REGISTRY_JSON =
  '{"-1001234567890":{"5001":{"name":"Shopping","kind":"standing"}},"0":{"0":{"name":"Inbox","channel":"pwa"}}}';

const decision = (union: ClassifiedUnionPlacement): BrainDecision => ({
  rung: 1,
  needs: { tier: 'standard', score: 3 },
  placement: { kind: 'none' },
  union,
  chosen: { worker: 'wb' },
  carry: { v: 1, tier: 'standard', score: 3, chain: ['wb'], hops: [] },
});

const CFG = {
  workers: [{ name: 'wb' }],
  model_router: { table: [{ worker: 'wb', max_tier: 'standard', max_score: 3 }] },
} as unknown as Awaited<ReturnType<NonNullable<RouteFilingDeps['loadConfigFn']>>>;

const unionOf = (
  choice: ClassifiedUnionPlacement['choice'],
  targets: string[],
  extra: Partial<ClassifiedUnionPlacement> = {},
): ClassifiedUnionPlacement => ({ choice, targets, confidence: 0.9, ...extra });

const PAYLOAD: RouteFilingPayload = {
  title: 'Weekly ops digest',
  short: 'The Monday digest run finished.',
  skill: 'weekly-ops-digest',
};
const PAYLOAD_TEXT = `${PAYLOAD.title}\n\n${PAYLOAD.short}`;

/** A `routeWorkItemFn` spy that records the item it was handed. */
function spy(union: ClassifiedUnionPlacement) {
  const calls: WorkItem[] = [];
  const fn = (async (item: WorkItem) => {
    calls.push(item);
    return decision(union);
  }) as unknown as NonNullable<RouteFilingDeps['routeWorkItemFn']>;
  return { fn, calls };
}

/** RF3's dependency set; `union` picks the brain's answer. */
function depsFor(union: ClassifiedUnionPlacement): RouteFilingDeps & { calls: WorkItem[] } {
  const s = spy(union);
  return {
    loadConfigFn: async () => CFG,
    readFileConfigFn: () => ({ keywordTopics: {}, inboxTopic: '0_0' }),
    readRegistryFn: () => parseTopicRegistryJson(JSON.parse(REGISTRY_JSON)),
    placementCandidatesFn: () => [
      {
        conversationId: 'vi-00000000000a',
        goal: 'weekly brief',
        status: 'done',
        inflight: false,
        routedTo: null,
        updatedAt: '2026-09-28T00:00:00.000Z',
      },
    ],
    routeWorkItemFn: s.fn,
    calls: s.calls,
  };
}

/** Capture stdout AND console.error for one command run. */
async function runCaptured(
  args: string[],
  deps: RouteFilingDeps = {},
): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = ((chunk: any, ...rest: any[]) => {
    out.push(String(chunk));
    return (process.stderr as any).write(chunk, ...rest);
  }) as any;
  const origError = console.error;
  console.error = (...parts: unknown[]) => { err.push(parts.map(String).join(' ')); };
  try {
    const code = await routeFilingCommand(args, deps);
    return { code, out, err };
  } finally {
    (process.stdout as any).write = origWrite;
    console.error = origError;
  }
}

function payloadFile(payload: unknown): string {
  const p = join(home, 'payload.json');
  writeFileSync(p, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  return p;
}

describe('route-filing - the one brain ask for a homeless filing (WP-C10) — account-isolation re-anchor (WP-18)', () => {
  it('RF1 maps every union answer onto a born-done card placement', () => {
    const ctx = { conversationIds: CONV_IDS, areaKeys: AREAS };
    const cases: Array<[ClassifiedUnionPlacement | undefined, FilingPlacement]> = [
      [unionOf('join', ['vi-00000000000a']), { kind: 'none' }],
      [unionOf('join', ['vi-0000000000ff']), { kind: 'none' }],
      [unionOf('place', ['-1001234567890_5001']), { kind: 'place', areaKey: '-1001234567890_5001' }],
      [unionOf('place', ['-1001234567890_9999']), { kind: 'none' }],
      [unionOf('new_area', []), { kind: 'bucket' }],
      [unionOf('split2', ['vi-00000000000a', '-1001234567890_5001']), { kind: 'none' }],
      [unionOf('split2', ['-1001234567890_5001', 'vi-00000000000a']), { kind: 'place', areaKey: '-1001234567890_5001' }],
      [unionOf('split2', ['new_area', 'vi-00000000000a']), { kind: 'bucket' }],
      [unionOf('current', []), { kind: 'none' }],
      [unionOf('join', ['vi-00000000000a'], { absentChoice: true }), { kind: 'none' }],
      [undefined, { kind: 'none' }],
    ];
    for (const [union, want] of cases) {
      const label = union === undefined ? 'undefined' : `${union.choice}${union.absentChoice ? ' absent' : ''} [${union.targets.join(',')}]`;
      assert.deepStrictEqual(resolveFilingPlacement(union, ctx), want, label);
    }
  });

  it('RF2 without a model_router block the ask never runs', async () => {
    const seen: WorkItem[] = [];
    const result = await runRouteFiling(
      PAYLOAD,
      { dryRun: false, noJudge: false },
      {
        loadConfigFn: async () => ({ workers: [{ name: 'wb' }] }) as unknown as typeof CFG,
        routeWorkItemFn: (async (item: WorkItem) => { seen.push(item); return decision(unionOf('join', ['vi-00000000000a'])); }) as unknown as NonNullable<RouteFilingDeps['routeWorkItemFn']>,
      },
    );
    assert.deepStrictEqual(result, { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'brain-not-configured' });
    assert.equal(seen.length, 0, 'the brain must not be asked');
  });

  it('RF3 a join answer is refused: no placement, and the ask is still shaped', async () => {
    const deps = depsFor(unionOf('join', ['vi-00000000000a']));
    const result = await runRouteFiling(PAYLOAD, { dryRun: false, noJudge: false }, deps);
    assert.deepStrictEqual(result, {
      ok: true,
      rung: 1,
      placement: { kind: 'none' },
      reason: 'no-placement',
    });
    assert.equal(deps.calls.length, 1, 'exactly one brain ask');
    const item = deps.calls[0];
    assert.equal(item.kind, 'filing');
    assert.equal(item.hasOrigin, false);
    assert.equal(item.askPlacement, true);
    assert.equal(item.topicKey, 'filing:weekly-ops-digest');
    assert.equal(item.conversationKey, 'filing:weekly-ops-digest');
    assert.equal(item.ladderMode, 'full');
    assert.equal(item.text, PAYLOAD_TEXT);
    assert.equal(item.store, 'voice-inbox');
    assert.equal(item.origin.channel, 'pwa');
    assert.deepStrictEqual(item.candidates.conversations.map((c) => c.id), ['vi-00000000000a']);
    assert.deepStrictEqual(item.candidates.areas.map((a) => a.id), ['-1001234567890_5001'], 'the inbox lane is excluded');
  });

  it('RF4 a new_area answer records the proposal unless --dry-run', async () => {
    const recorded: unknown[][] = [];
    const recordAreaProposalFn = (async (...args: unknown[]) => { recorded.push(args); }) as unknown as NonNullable<RouteFilingDeps['recordAreaProposalFn']>;

    const live = depsFor(unionOf('new_area', []));
    const liveResult = await runRouteFiling(PAYLOAD, { dryRun: false, noJudge: false }, { ...live, recordAreaProposalFn });
    assert.deepStrictEqual(liveResult.placement, { kind: 'bucket' });
    assert.equal(recorded.length, 1, 'one area_proposed write');
    assert.equal(recorded[0][0], 'filing:weekly-ops-digest');
    assert.equal(recorded[0][1], PAYLOAD_TEXT);

    const shadow = depsFor(unionOf('new_area', []));
    const shadowResult = await runRouteFiling(PAYLOAD, { dryRun: true, noJudge: false }, { ...shadow, recordAreaProposalFn });
    assert.deepStrictEqual(shadowResult.placement, { kind: 'bucket' });
    assert.equal(recorded.length, 1, '--dry-run writes no event');
  });

  it('RF5 an unavailable brain is rung 3 with brain-unavailable', async () => {
    const deps = depsFor(unionOf('join', ['vi-00000000000a']));
    const result = await runRouteFiling(PAYLOAD, { dryRun: false, noJudge: false }, {
      ...deps,
      routeWorkItemFn: (async () => undefined) as unknown as NonNullable<RouteFilingDeps['routeWorkItemFn']>,
    });
    assert.deepStrictEqual(result, { ok: true, rung: 3, placement: { kind: 'none' }, reason: 'brain-unavailable' });
  });

  it('RF6 --no-judge puts the ladder in no-judge mode', async () => {
    const deps = depsFor(unionOf('join', ['vi-00000000000a']));
    await runRouteFiling(PAYLOAD, { dryRun: false, noJudge: true }, deps);
    assert.equal(deps.calls[0].ladderMode, 'no-judge');
  });

  it('RF7 usage errors exit 2, print the SPEC stderr line and nothing on stdout', async () => {
    const missing = join(home, 'nope.json');
    const emptyTitle = payloadFile({ title: '', short: 's', skill: 'k' });

    const noFlag = await runCaptured([]);
    assert.equal(noFlag.code, 2);
    assert.deepStrictEqual(noFlag.err, ['route-filing: --payload-file <path> is required']);
    assert.deepStrictEqual(noFlag.out, []);

    const unreadable = await runCaptured(['--payload-file', missing]);
    assert.equal(unreadable.code, 2);
    assert.equal(unreadable.err.length, 1);
    assert.ok(
      unreadable.err[0].startsWith('route-filing: cannot read the payload file: '),
      `got: ${unreadable.err[0]}`,
    );
    assert.ok(unreadable.err[0].includes(missing), 'the message carries the path');
    assert.deepStrictEqual(unreadable.out, []);

    const bad = await runCaptured(['--payload-file', emptyTitle]);
    assert.equal(bad.code, 2);
    assert.deepStrictEqual(
      bad.err,
      ['route-filing: the payload needs a non-empty "title" string, a "short" string and a "skill" string'],
    );
    assert.deepStrictEqual(bad.out, []);
  });

  it('RF8 stdout is exactly ONE line even when the ask prints', async () => {
    const deps = depsFor(unionOf('join', ['vi-00000000000a']));
    const run = await runCaptured(['--payload-file', payloadFile(PAYLOAD)], {
      ...deps,
      routeWorkItemFn: (async (...a: unknown[]) => {
        console.log('noise from the ask');
        return (deps.routeWorkItemFn as (...x: unknown[]) => Promise<BrainDecision | undefined>)(...(a as []));
      }) as unknown as NonNullable<RouteFilingDeps['routeWorkItemFn']>,
    });
    assert.equal(run.code, 0);
    assert.equal(run.out.length, 1, `stdout lines: ${JSON.stringify(run.out)}`);
    const lines = run.out[0].split('\n').filter((l) => l.length > 0);
    assert.equal(lines.length, 1, 'exactly one line, nothing before or after');
    assert.deepStrictEqual(JSON.parse(lines[0]), {
      ok: true,
      rung: 1,
      placement: { kind: 'none' },
      reason: 'no-placement',
    });
  });
});
