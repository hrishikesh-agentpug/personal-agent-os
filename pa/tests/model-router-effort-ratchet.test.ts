// Effort-ratchet tests (SPEC plans/2026-09-22-effort-stickiness-SPEC.md).
// Pure fold: fresh/up/held/down incl. k=1, partial history, score-less
// entries. Tail-reader: filter, order, cap, tail bytes, never-throws.
// Router integration: held score must NEVER reach satisfies()/worker
// stickiness — the capability envelope always sees the raw needs score.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveEffortMove, readEffortHistory } from '../src/lib/model-router/effort-ratchet.js';
import type { EffortHistoryEntry } from '../src/lib/model-router/effort-ratchet.js';
import { routeTurn } from '../src/lib/model-router/router.js';
import type { RouteTurnInput } from '../src/lib/model-router/router.js';
import type { EffortScore, ModelRouterConfig } from '../src/types.js';

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'effort-ratchet-'));
  process.env.PA_HOME = home;
});
afterEach(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* scratch */ }
  delete process.env.PA_HOME;
});

function shadowPath(name = 'shadow'): string {
  return join(home, `${name}.jsonl`);
}

function shadowLines(name = 'shadow'): any[] {
  const p = shadowPath(name);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------------------
// Pure fold
// ---------------------------------------------------------------------------

describe('resolveEffortMove (pure fold)', () => {
  it('no history -> fresh at need', () => {
    assert.deepEqual(resolveEffortMove(3, [], 2), { effective: 3, move: 'fresh' });
    assert.deepEqual(resolveEffortMove(5, [], 2), { effective: 5, move: 'fresh' });
  });

  it('a score-less newest record yields no held level -> fresh', () => {
    const hist: EffortHistoryEntry[] = [{}];
    assert.deepEqual(resolveEffortMove(2, hist, 2), { effective: 2, move: 'fresh' });
  });

  it('need > held -> up, even with one prior record', () => {
    const hist: EffortHistoryEntry[] = [{ score: 3 }];
    assert.deepEqual(resolveEffortMove(5, hist, 2), { effective: 5, move: 'up' });
  });

  it('held level prefers effortScore over raw score', () => {
    // newest prior: raw 5 but APPLIED 2 (a down turn) -> held is 2, so a
    // need of 3 moves UP. With applied 5 the same shape holds at 5.
    const heldLow: EffortHistoryEntry[] = [{ score: 5, effortScore: 2 }];
    assert.deepEqual(resolveEffortMove(3, heldLow, 2), { effective: 3, move: 'up' });
    const heldHigh: EffortHistoryEntry[] = [{ score: 2, effortScore: 5 }];
    assert.deepEqual(resolveEffortMove(5, heldHigh, 2), { effective: 5, move: 'held' });
    assert.deepEqual(resolveEffortMove(4, heldHigh, 2), { effective: 5, move: 'held' });
  });

  it('need === held -> held (no bust)', () => {
    const hist: EffortHistoryEntry[] = [{ score: 4, effortScore: 4 }, { score: 5 }];
    assert.deepEqual(resolveEffortMove(4, hist, 2), { effective: 4, move: 'held' });
  });

  it('a single low turn between high turns -> held (k=2)', () => {
    const hist: EffortHistoryEntry[] = [{ score: 2, effortScore: 5 }, { score: 5, effortScore: 5 }];
    assert.deepEqual(resolveEffortMove(2, hist, 2), { effective: 5, move: 'held' });
  });

  it('down after k consecutive lows -> straight to need', () => {
    const hist: EffortHistoryEntry[] = [
      { score: 2, effortScore: 5 },
      { score: 3, effortScore: 5 },
      { score: 5, effortScore: 5 },
    ];
    assert.deepEqual(resolveEffortMove(2, hist, 2), { effective: 2, move: 'down' });
  });

  it('down re-anchors: the newest record was itself a down turn', () => {
    // After a down lands, effortScore recorded = need; the NEXT turn's h is
    // the lowered level — the ratchet does not drift back up on its own.
    const hist: EffortHistoryEntry[] = [
      { score: 2, effortScore: 2 }, // the down turn that landed
      { score: 3, effortScore: 5 },
      { score: 3, effortScore: 5 },
    ];
    assert.deepEqual(resolveEffortMove(2, hist, 2), { effective: 2, move: 'held' });
    assert.deepEqual(resolveEffortMove(4, hist, 2), { effective: 4, move: 'up' });
  });

  it('k=1 drops immediately on the first low turn', () => {
    const hist: EffortHistoryEntry[] = [{ score: 2, effortScore: 5 }];
    assert.deepEqual(resolveEffortMove(2, hist, 1), { effective: 2, move: 'down' });
  });

  it('partial history (< k usable records) can never satisfy the down test', () => {
    const hist: EffortHistoryEntry[] = [{ score: 2, effortScore: 5 }];
    assert.deepEqual(resolveEffortMove(2, hist, 2), { effective: 5, move: 'held' });
  });

  it('score-less records inside the newest k never count as lows', () => {
    // Newest k=2 raw scores: [undefined, 2] — a score-less entry fails the
    // all-low check, so the turn is held even though a low exists.
    const hist: EffortHistoryEntry[] = [
      { effortScore: 5 },            // score-less newest (reader would skip it)
      { score: 2, effortScore: 5 },
      { score: 2, effortScore: 5 },
    ];
    assert.deepEqual(resolveEffortMove(2, hist, 2), { effective: 5, move: 'held' });
  });
});

// ---------------------------------------------------------------------------
// Tail reader
// ---------------------------------------------------------------------------

function seedShadow(p: string): void {
  const lines = [
    JSON.stringify({ topicKey: 'T', store: 'telegram', score: 5, effortScore: 5, at: 'a' }),
    JSON.stringify({ topicKey: 'other', store: 'telegram', score: 3 }),
    JSON.stringify({ topicKey: 'T', store: 'voice-inbox', score: 4 }),
    '{"broken": true,',
    JSON.stringify({ topicKey: 'T', store: 'telegram', score: 9 }), // invalid score
    JSON.stringify({ topicKey: 'T', store: 'telegram', score: 2, effortScore: 5 }),
    JSON.stringify({ topicKey: 'T', store: 'telegram', score: 3 }),
  ];
  writeFileSync(p, lines.join('\n') + '\n');
}

describe('readEffortHistory (tail reader)', () => {
  it('filters to {topicKey, store}, newest-first, effortScore preferred', () => {
    const p = shadowPath();
    seedShadow(p);
    const hist = readEffortHistory(p, 'T', 'telegram', 10);
    assert.equal(hist.length, 3);
    assert.deepEqual(hist[0], { score: 3 });
    assert.deepEqual(hist[1], { score: 2, effortScore: 5 });
    assert.deepEqual(hist[2], { score: 5, effortScore: 5 });
  });

  it('voice-inbox store matches only its own lines', () => {
    const p = shadowPath();
    seedShadow(p);
    const hist = readEffortHistory(p, 'T', 'voice-inbox', 10);
    assert.deepEqual(hist, [{ score: 4 }]);
  });

  it('stops early at needLines', () => {
    const p = shadowPath();
    seedShadow(p);
    assert.deepEqual(readEffortHistory(p, 'T', 'telegram', 1), [{ score: 3 }]);
    assert.equal(readEffortHistory(p, 'T', 'telegram', 2).length, 2);
  });

  it('skips unparseable and score-less lines; a torn final line is ignored', () => {
    const p = shadowPath();
    seedShadow(p);
    appendFileSync(p, JSON.stringify({ topicKey: 'T', store: 'telegram' }) + '\n'); // parseable but score-less
    appendFileSync(p, '{"topicKey":"T","store":"telegram",'); // torn tail
    const hist = readEffortHistory(p, 'T', 'telegram', 10);
    assert.equal(hist.length, 3); // same three usable records
  });

  it('missing file -> [] and never throws', () => {
    assert.deepEqual(readEffortHistory(join(home, 'nope.jsonl'), 'T', 'telegram', 2), []);
    assert.deepEqual(readEffortHistory(home, 'T', 'telegram', 2), []); // a directory
  });

  it('tail-byte limit bounds the scan (no whole-file rescan)', () => {
    const p = shadowPath();
    seedShadow(p);
    const last = JSON.stringify({ topicKey: 'T', store: 'telegram', score: 3 });
    // Enough bytes for '\n' + last line only -> exactly the newest record.
    const hist = readEffortHistory(p, 'T', 'telegram', 10, Buffer.byteLength(last) + 1);
    assert.deepEqual(hist, [{ score: 3 }]);
    // A slice that lands mid-line drops the partial first line — the
    // boundary-aligned case above proves a complete line is NOT dropped.
    const mid = readEffortHistory(p, 'T', 'telegram', 10, Buffer.byteLength(last));
    assert.deepEqual(mid, []);
  });

  it('invalid/edge arguments fail open to []', () => {
    const p = shadowPath();
    seedShadow(p);
    assert.deepEqual(readEffortHistory(p, 'T', 'telegram', 0), []);
    assert.deepEqual(readEffortHistory(p, 'T', 'telegram', Number.NaN), []);
  });
});

// ---------------------------------------------------------------------------
// Router integration (stubbed seams; real routeTurn)
// ---------------------------------------------------------------------------

const TABLE = [
  { worker: 'agy', max_tier: 'rich_toolchain' as const, max_score: 5 as const },
  { worker: 'codex', max_tier: 'quick_lookup' as const, max_score: 2 as const },
];

function askFor(score: EffortScore, tier = 'quick_lookup') {
  return async () => ({
    ok: true as const,
    answers: {
      tier: { type: 'choice' as const, choice: tier, probabilities: {}, confidence: 0.9 },
      score: { type: 'choice' as const, choice: String(score), probabilities: {}, confidence: 0.8 },
    },
    usage: { inputTokens: 1, outputTokens: 1 },
    latencyMs: 1,
    status: 200,
    retries: 0,
  });
}

function routerInput(over: Partial<RouteTurnInput>, config: Partial<ModelRouterConfig>): RouteTurnInput {
  return {
    topicKey: '123_5001',
    store: 'telegram',
    threadId: '5001',
    conversationKey: 'conv-1',
    text: 'please do the thing',
    textSource: 'turn-text',
    pinPresent: false,
    baselineWorker: 'agy',
    workerNames: ['agy', 'codex'],
    now: new Date('2026-09-22T00:00:00Z'),
    nowPeak: () => false,
    availability: async () => true,
    ...over,
    config: {
      table: TABLE,
      shadow_path: shadowPath(),
      ...config,
    } as ModelRouterConfig,
  };
}

describe('routeTurn + effort ratchet', () => {
  it('fresh thread: effective = need, effortMove fresh lands in the shadow', async () => {
    const r = await routeTurn(
      routerInput(
        { ask: askFor(3), readEffortHistory: () => [] },
        {},
      ),
    );
    assert.equal(r.outcome, 'routed');
    assert.equal(r.chosen?.worker, 'agy'); // agy row ranks first; tunable none -> recategorize
    const line = shadowLines()[0];
    assert.equal(line.effortMove, 'fresh');
    assert.equal(line.effortScore, 3);
  });

  it('second consecutive low turn on a held-5 thread projects the LOWER effort (down)', async () => {
    const hist: EffortHistoryEntry[] = [
      { score: 2, effortScore: 5 },
      { score: 3, effortScore: 5 },
    ];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor(2),
          readContext: () => ({ priorTurns: [], incumbentWorker: 'codex' }),
          readEffortHistory: () => hist,
        },
        {},
      ),
    );
    assert.equal(r.outcome, 'routed');
    assert.equal(r.chosen?.worker, 'codex'); // sticky keep
    assert.equal(r.chosen?.effort, 'low');   // codex map 2 -> low
    assert.equal(r.chosen?.outcome, 'applied');
    const line = shadowLines()[0];
    assert.equal(line.effortMove, 'down');
    assert.equal(line.effortScore, 2);
    assert.equal(line.score, 2); // raw need recorded alongside
  });

  it('a held-high score does NOT touch satisfies()/worker stickiness (incumbent kept)', async () => {
    // KNOWN-BAD probe: codex's row caps at max_score 2. If the held-5 score
    // leaked into the capability envelope, the incumbent would be
    // 'unsatisfiable' and the resolve would fall to agy — the exact spurious
    // stickiness break the spec forbids.
    const hist: EffortHistoryEntry[] = [
      { score: 4, effortScore: 5 },
      { score: 5, effortScore: 5 },
    ];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor(2),
          readContext: () => ({ priorTurns: [], incumbentWorker: 'codex' }),
          readEffortHistory: () => hist,
        },
        {},
      ),
    );
    assert.equal(r.outcome, 'routed');
    assert.equal(r.chosen?.worker, 'codex', 'incumbent must be kept — envelope sees raw score 2');
    assert.equal(r.reason, 'sticky-keep');
    // ...but the effort still projects at the HELD level (the ratchet's only job).
    assert.equal(r.chosen?.effort, 'high'); // codex map 5 -> high
    const line = shadowLines()[0];
    assert.equal(line.effortMove, 'held');
    assert.equal(line.effortScore, 5);
    assert.equal(line.score, 2);
  });

  it('single low turn is held; down lands only after the k-th prior low', async () => {
    const hist: EffortHistoryEntry[] = [
      { score: 2, effortScore: 5 }, // one low only
      { score: 5, effortScore: 5 },
    ];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor(2),
          readContext: () => ({ priorTurns: [], incumbentWorker: 'codex' }),
          readEffortHistory: () => hist,
        },
        {},
      ),
    );
    assert.equal(r.chosen?.worker, 'codex');
    assert.equal(r.chosen?.effort, 'high'); // held at 5 -> codex map 5
    const line = shadowLines()[0];
    assert.equal(line.effortMove, 'held');
    assert.equal(line.effortScore, 5);
  });

  it('ratchet applies on the table-rank path too (no incumbent)', async () => {
    const hist: EffortHistoryEntry[] = [
      { score: 2, effortScore: 5 },
      { score: 3, effortScore: 5 },
    ];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor(2),
          readContext: () => ({ priorTurns: [] }), // no incumbent -> fresh resolve
          readEffortHistory: () => hist,
        },
        {},
      ),
    );
    assert.equal(r.outcome, 'routed');
    assert.equal(r.chosen?.worker, 'agy'); // first satisfying row
    const line = shadowLines()[0];
    assert.equal(line.effortMove, 'down');
    assert.equal(line.effortScore, 2);
  });

  it('end-to-end on the REAL shadow file: writer records feed the next turn\'s fold', async () => {
    // No readEffortHistory stub — routeTurn reads back the JSONL it wrote.
    // Incumbent agy (envelope max 5, so score-5 turns stay sticky) with an
    // effort map so the projected string is observable. Sequence at k=2:
    // fresh(5) -> held(2->5) -> held(2->5: newest-2 priors still contain the
    // high turn) -> down(2: two PRIOR recorded lows) -> held re-anchored @2.
    const run = async (score: EffortScore) =>
      routeTurn(
        routerInput(
          {
            ask: askFor(score),
            readContext: () => ({ priorTurns: [], incumbentWorker: 'agy' }),
          },
          { effort_projection: { agy: { tunable: 'effort', map: { 1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' } } } },
        ),
      );

    let r = await run(5);
    assert.equal(r.chosen?.worker, 'agy');
    assert.equal(r.chosen?.effort, 'max');
    assert.equal(shadowLines().at(-1).effortMove, 'fresh');

    r = await run(2);
    assert.equal(shadowLines().at(-1).effortMove, 'held');
    assert.equal(shadowLines().at(-1).effortScore, 5);
    assert.equal(r.chosen?.effort, 'max'); // held at 5

    r = await run(2); // newest-2 priors are [2, 5] — high turn still inside -> held
    assert.equal(shadowLines().at(-1).effortMove, 'held');
    assert.equal(r.chosen?.effort, 'max');

    r = await run(2); // now the newest-2 priors are [2, 2] -> down
    assert.equal(shadowLines().at(-1).effortMove, 'down');
    assert.equal(shadowLines().at(-1).effortScore, 2);
    assert.equal(r.chosen?.effort, 'low');

    r = await run(2); // re-anchored: h is now 2, need === h -> held (no bust)
    const last = shadowLines().at(-1);
    assert.equal(last.effortMove, 'held');
    assert.equal(last.effortScore, 2);
    assert.equal(r.chosen?.effort, 'low');
  });

  it('worker switch: held score survives the escape and re-projects on model-suffix (applied unchanged)', async () => {
    // Held-5 thread; this turn needs 5 -> codex (max_score 2) is unsatisfiable,
    // the resolve escapes capability-UP to agy (tunable 'model-suffix'). The held
    // SCORE re-projects: outcome stays 'applied', effortScore records 5.
    const hist: EffortHistoryEntry[] = [
      { score: 4, effortScore: 5 },
      { score: 5, effortScore: 5 },
    ];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor(5),
          readContext: () => ({ priorTurns: [], incumbentWorker: 'codex' }),
          readEffortHistory: () => hist,
        },
        {},
      ),
    );
    assert.equal(r.outcome, 'routed');
    assert.equal(r.chosen?.worker, 'agy'); // capability-UP escape, not the ratchet's doing
    assert.equal(r.chosen?.outcome, 'applied'); // tunable:model-suffix -> applied
    const line = shadowLines()[0];
    assert.equal(line.effortMove, 'held'); // need 5 === held 5 -> no bust
    assert.equal(line.effortScore, 5);     // worker-agnostic score carried across the switch
  });

  it('nothing-available records carry the ratcheted effortScore (held level survives a fail-open turn)', async () => {
    // KNOWN-BAD probe for the verify fix: without effortScore on the
    // nothing-available line, the reader's `?? score` fallback treats its raw
    // score-2 as "applied" — h re-anchors to 2 with zero hysteresis and the
    // next turn projects LOW despite a held-5 thread.
    const run = async (score: EffortScore, avail: boolean) =>
      routeTurn(
        routerInput(
          {
            ask: askFor(score),
            readContext: () => ({ priorTurns: [], incumbentWorker: 'agy' }),
            availability: async () => avail,
          },
          { effort_projection: { agy: { tunable: 'effort', map: { 1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' } } } },
        ),
      );

    let r = await run(5, true);
    assert.equal(r.chosen?.worker, 'agy');
    assert.equal(shadowLines().at(-1).effortMove, 'fresh');

    r = await run(2, false); // nothing-available fail-open
    assert.equal(r.outcome, 'fail-open');
    const fo = shadowLines().at(-1);
    assert.equal(fo.reason, 'nothing-available');
    assert.equal(fo.score, 2);
    assert.equal(fo.effortMove, 'held');    // ONE prior low < k=2 -> held
    assert.equal(fo.effortScore, 5);        // anchored at 5, not re-anchored to 2

    r = await run(2, true); // next turn reads that record: h is still 5
    assert.equal(r.chosen?.effort, 'max');  // held at 5 — not 'low'
    assert.equal(shadowLines().at(-1).effortMove, 'held');
  });

  it('down_after_consecutive_lows: 1 drops on the first low turn', async () => {
    const hist: EffortHistoryEntry[] = [{ score: 2, effortScore: 5 }];
    const r = await routeTurn(
      routerInput(
        {
          ask: askFor(2),
          readContext: () => ({ priorTurns: [], incumbentWorker: 'codex' }),
          readEffortHistory: () => hist,
        },
        { effort_ratchet: { down_after_consecutive_lows: 1 } },
      ),
    );
    assert.equal(r.chosen?.effort, 'low');
    const line = shadowLines()[0];
    assert.equal(line.effortMove, 'down');
  });
});
