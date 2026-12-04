// WP-RP11 — the static grid (SPEC §2.6, §4.14).
//
// The grid answers ONE question before a policy change is applied: if the
// operator's compiled policy were in force right now, would any cell of the
// routing table break one of their own rules? It answers it by calling the REAL
// `routeTurn` — never `resolveFromTable`, never `tier-eval.ts` — with every
// effect injected: the ask is a fixed answer, availability is a mask, the fleet
// is a stub, and the shadow record goes to a collector (no file IO, F3/RP-C14).
//
// Fixture (SPEC §4.14): table `wa` quick_lookup/2, `wb` standard/4,
// `wc` rich_toolchain/5; workers `wa wb wc wd`; configs built as YAML text and
// parsed with the REAL `parseConfigText`; every time read from the fixed
// NOW through a seam, never `Date.now()`.
//
// The cell arithmetic is HAND-COMPUTED per case, not read back from the run:
//
//   needs   = 4 tiers x scores 1-5 = 20
//   masks   = M0 + M1 + MU(w) + MH(w) per table worker = 2 + 2k
//   chainP  = neutral + favour(w) per table worker = 1 + k
//   incumb. = none, plus each table worker — ONLY on the neutral pass of M0/M1
//   cells   = needs x times x [ masks x (1 + k) + 2 x k ]
//
// so for k = 3 with the default three time points (8 masks):
// 20 x 3 x [ 8 x 4 + 6 ] = 20 x 3 x 38 = 2280.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfigText } from '../src/config.js';
import type { PaConfig } from '../src/types.js';
import type { Assertion } from '../src/lib/model-router/policy/assert.js';
import { shippedOnlyProfiles } from '../src/lib/model-router/profiles.js';
import {
  runPolicyGrid,
  gridTimePoints,
  gridMasks,
  GRID_MAX_CELLS,
  GRID_MAX_MS,
} from '../src/lib/model-router/policy/simulate.js';

process.env.PA_NOTIFY_DISABLED = '1';

const NOW = new Date('2026-01-07T07:00:00Z');

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'model-router-policy-grid-'));
  process.env.PA_HOME = home;
});
afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* scratch */
  }
  delete process.env.PA_HOME;
});

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** The worker block every fixture needs — `parseConfigText` requires `workers`. */
const FIXTURE_WORKERS = `
workers:
  - name: wa
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 1
  - name: wb
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 2
  - name: wc
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 3
  - name: wd
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 4
`;

/** The §4.14 table, in the order the case asks for. `order` is the row list. */
function tableYaml(order: Array<'wa' | 'wb' | 'wc'>): string {
  const rows: Record<string, string> = {
    wa: '    - worker: wa\n      max_tier: quick_lookup\n      max_score: 2\n      model: ma\n',
    wb: '    - worker: wb\n      max_tier: standard\n      max_score: 4\n      model: mb\n',
    wc: '    - worker: wc\n      max_tier: rich_toolchain\n      max_score: 5\n      model: mc\n',
  };
  return `model_router:\n  sticky: true\n  table:\n${order.map((w) => rows[w]).join('')}`;
}

function cfg(parts: string): PaConfig {
  return parseConfigText(`${parts}\n${FIXTURE_WORKERS}`, 'X:/fixture/config.yaml');
}

/** Scoring block. */
function scoringYaml(extra = ''): string {
  return `  scoring:\n    min_headroom:\n      default: 0.1\n${extra}`;
}

function gridInput(over: Record<string, unknown> = {}) {
  const proposed = (over.proposed as PaConfig) ?? cfg(tableYaml(['wa', 'wb', 'wc']));
  return {
    proposed,
    current: (over.current as PaConfig) ?? proposed,
    assertions: (over.assertions as Assertion[]) ?? [],
    policyText: '',
    dropsLegacyPeak: null,
    profiles: shippedOnlyProfiles(),
    nowMs: () => NOW.getTime(),
    ...over,
  };
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(d, entry.name), rel);
      else out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

// ══════════════════════════════════════════════════════════════════════════════
// G1 — no assertions, healthy table: the whole grid runs and passes
// ══════════════════════════════════════════════════════════════════════════════
describe('G1: healthy table, no assertions', () => {
  it('runs the hand-computed cell count and passes with nothing failed', async () => {
    // Hand-computed: needs 20 x times 3 x [ masks 8 x (1 + k 3) + 2 x k 3 ]
    //              = 20 x 3 x [ 32 + 6 ] = 20 x 3 x 38 = 2280.
    const report = await runPolicyGrid(gridInput());

    assert.equal(report.cells, 2280);
    assert.equal(report.passed, true);
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.unresolvable, []);
    assert.equal(report.aborted, undefined);
    assert.equal(report.a0b, undefined);
    // Every cell is accounted for in exactly one count class.
    assert.equal(report.counts.routed + report.counts.failOpen + report.counts.rung2, report.cells);
    // A0a: every M0/neutral/no-incumbent cell routed (nothing unresolvable).
    assert.equal(report.unresolvable.length, 0);
  });

  it('§2.18 pins the two caps', () => {
    assert.equal(GRID_MAX_CELLS, 50_000);
    assert.equal(GRID_MAX_MS, 60_000);
  });

  it('the default axis is exactly the three pinned time points', () => {
    const points = gridTimePoints(cfg(tableYaml(['wa', 'wb', 'wc'])));
    assert.deepEqual(
      points.map((d) => d.toISOString()),
      [
        '2026-01-07T07:00:00.000Z', // Wed, inside the default Mon-Fri 06:00-10:00 peak
        '2026-01-07T12:00:00.000Z', // Wed, off-peak
        '2026-01-10T07:00:00.000Z', // Sat
      ],
    );
  });

  it('a rule window and an explicit peak override each add their first matching day', () => {
    const points = gridTimePoints(
      cfg(
        `${tableYaml(['wa', 'wb', 'wc'])}\ncost_tier:\n  peak_window_utc:\n    days: [2, 4]\n    start_hour: 9\n    end_hour: 11\n  rules:\n    - workers: [wa]\n      action: ban\n      window:\n        days: [6]\n        start_hour: 3\n        end_hour: 4\n`,
      ),
    );
    // Week starts Sunday 2026-01-04. First matching day of {6} is Sat 01-10 at
    // 03:00; of {2,4} is Tue 01-06 at 09:00. Sorted with the three defaults.
    assert.deepEqual(
      points.map((d) => d.toISOString()),
      [
        '2026-01-06T09:00:00.000Z',
        '2026-01-07T07:00:00.000Z',
        '2026-01-07T12:00:00.000Z',
        '2026-01-10T03:00:00.000Z',
        '2026-01-10T07:00:00.000Z',
      ],
    );
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G2 — CAN-FAIL PROOF OF THE GRID ITSELF: an assertion the table really breaks
// ══════════════════════════════════════════════════════════════════════════════
describe('G2: never-dispatch wb with NO ban rule fails', () => {
  const assertion: Assertion = {
    id: 'never-wb',
    kind: 'never-dispatch',
    params: { worker: 'wb', when: 'always' },
    text: 'never use wb',
    strength: 'hard',
  };

  it('reports passed false with a failed entry for that id', async () => {
    const report = await runPolicyGrid(gridInput({ assertions: [assertion] }));

    assert.equal(report.passed, false);
    assert.ok(report.failed.length > 0, 'the grid must be able to fail');
    const hits = report.failed.filter((f) => f.assertionId === 'never-wb');
    assert.ok(hits.length > 0, 'the violated assertion must be reported by id');
    // §2.6 caps `failed` at 50 entries.
    assert.ok(report.failed.length <= 50, 'failed is capped at 50');
    for (const f of hits) {
      assert.ok(f.cellKey.length > 0);
      assert.ok(Array.isArray(f.chain));
    }
    // A violation always carries the decision that broke the rule.
    assert.ok(hits.every((h) => h.chosen === 'wb' || h.chain.includes('wb')));
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G3 — the same assertion, made true by the ban rule that enforces it
// ══════════════════════════════════════════════════════════════════════════════
describe('G3: the ban rule that enforces never-dispatch wb', () => {
  it('passes once wb is banned at every time point', async () => {
    const banAll = `\ncost_tier:\n  rules:\n    - workers: [wb]\n      action: ban\n      window:\n        days: [0, 1, 2, 3, 4, 5, 6]\n        start_hour: 0\n        end_hour: 24\n`;
    const proposed = cfg(`${tableYaml(['wa', 'wb', 'wc'])}${banAll}`);
    // The always-on ban adds its own time point (Sun 2026-01-04T00:00Z), so the
    // hand-computed count is 20 x 4 x 38 = 3040.
    const report = await runPolicyGrid(
      gridInput({
        proposed,
        assertions: [
          {
            id: 'never-wb',
            kind: 'never-dispatch',
            params: { worker: 'wb', when: 'always' },
            text: 'never use wb',
            strength: 'hard',
          },
        ],
      }),
    );

    assert.equal(report.cells, 20 * 4 * 38);
    assert.equal(report.passed, true);
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.unresolvable, []);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G4 — A0a: a table with nothing routable left is UNRESOLVABLE, never passed
// ══════════════════════════════════════════════════════════════════════════════
describe('G4: a ban on every worker leaves cells unresolvable (A0a)', () => {
  it('reports unresolvable cell keys and fails the run', async () => {
    const banEvery = `\ncost_tier:\n  rules:\n    - workers: [wa, wb, wc]\n      action: ban\n      window:\n        days: [0, 1, 2, 3, 4, 5, 6]\n        start_hour: 0\n        end_hour: 24\n`;
    const proposed = cfg(`${tableYaml(['wa', 'wb', 'wc'])}${banEvery}`);
    // `current` carries an explicit empty rules array, so A0b is satisfied and
    // the ONLY verdict under test here is A0a.
    const current = cfg(`${tableYaml(['wa', 'wb', 'wc'])}\ncost_tier:\n  rules: []\n`);
    const report = await runPolicyGrid(gridInput({ proposed, current }));

    assert.equal(report.passed, false);
    assert.ok(report.unresolvable.length > 0, 'A0a must report unresolvable cells');
    assert.ok(report.unresolvable.length <= 50, 'unresolvable is capped at 50');
    assert.equal(report.a0b, undefined, 'A0b is satisfied by the explicit empty rules');
    // A0a fires on the M0/neutral/no-incumbent cells only.
    for (const key of report.unresolvable) {
      assert.match(key, /^[^/]+\/[^/]+\/[^/]+\/M0\/neutral\/-$/);
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G5 — A0b: a proposed ban rule silently drops the legacy z.ai peak demote
// ══════════════════════════════════════════════════════════════════════════════
describe('G5: A0b legacy peak carried forward', () => {
  it('flags legacy-peak-dropped when the only new rule is a ban', async () => {
    const current = cfg(`${tableYaml(['wa', 'wb', 'wc'])}\n`);
    const proposed = cfg(
      `${tableYaml(['wa', 'wb', 'wc'])}\n  zai_workers:\n    - wa\ncost_tier:\n  rules:\n    - workers: [wa]\n      action: ban\n      window:\n        days: [0, 1, 2, 3, 4, 5, 6]\n        start_hour: 0\n        end_hour: 24\n`,
    );
    const report = await runPolicyGrid(gridInput({ proposed, current }));

    assert.equal(report.a0b, 'legacy-peak-dropped');
    assert.equal(report.passed, false);
    // Isolated: nothing else failed.
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.unresolvable, []);
  });

  it('passes A0b when the proposed rules keep the peak demote for zai_workers', async () => {
    const current = cfg(`${tableYaml(['wa', 'wb', 'wc'])}\n`);
    const proposed = cfg(
      `${tableYaml(['wa', 'wb', 'wc'])}\n  zai_workers:\n    - wa\ncost_tier:\n  rules:\n    - workers: [wa]\n      action: demote\n      window:\n        days: [1, 2, 3, 4, 5]\n        start_hour: 6\n        end_hour: 10\n`,
    );
    const report = await runPolicyGrid(gridInput({ proposed, current }));

    assert.equal(report.a0b, undefined);
    assert.equal(report.passed, true);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G6 — soft `prefer` follows the TABLE order, and only the neutral pass judges it
// ══════════════════════════════════════════════════════════════════════════════
describe('G6: prefer wb over wa reads the table order (RP-C13)', () => {
  const prefer: Assertion = {
    id: 'prefer-wb',
    kind: 'prefer',
    params: { worker: 'wb', over: 'wa' },
    text: 'prefer wb over wa',
    strength: 'soft',
  };

  it('passes when wb is ordered before wa', async () => {
    const report = await runPolicyGrid(
      gridInput({ proposed: cfg(tableYaml(['wb', 'wa', 'wc'])), assertions: [prefer] }),
    );
    assert.equal(report.passed, true);
    assert.deepEqual(report.failed, []);
  });

  it('fails when wa is ordered before wb, and never on the favour pass', async () => {
    const report = await runPolicyGrid(
      gridInput({ proposed: cfg(tableYaml(['wa', 'wb', 'wc'])), assertions: [prefer] }),
    );

    assert.equal(report.passed, false);
    assert.ok(report.failed.length > 0);
    assert.ok(report.failed.every((f) => f.assertionId === 'prefer-wb'));
    for (const f of report.failed) {
      // Soft assertions are judged only on neutral/no-incumbent M0/M1 cells, so
      // every failure carries /neutral/ — the favour(wa) pass can never produce
      // one (its chain order is the ask's, not the table's).
      assert.match(f.cellKey, /\/neutral\//);
      assert.ok(!f.cellKey.includes('/favour('), 'the favour pass must never judge a soft assertion');
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G7 — min-headroom masks are unconditional (scoring always runs)
// ══════════════════════════════════════════════════════════════════════════════
describe('G7: min-headroom masks', () => {
  const minHeadroomWa: Assertion = {
    id: 'mh-wa',
    kind: 'min-headroom',
    params: { worker: 'wa', floor: 0.2 },
    text: 'keep 20% of wa allowance',
    strength: 'hard',
  };

  it('the MH masks are built and wa is demoted on them', async () => {
    const proposed = cfg(
      `${tableYaml(['wa', 'wb', 'wc'])}\n${scoringYaml('      wa: 0.2\n')}`,
    );
    const report = await runPolicyGrid(gridInput({ proposed, assertions: [minHeadroomWa] }));

    // MH(w) per table worker always exists: 5 + 3 = 8 masks,
    // so 20 x 3 x [ 8 x 4 + 6 ] = 20 x 3 x 38 = 2280.
    assert.equal(report.cells, 2280);
    // wa sits at min_headroom(wa) - 0.01 = 0.19 on every MH(wa) cell, so it is
    // demoted there and the assertion cannot be violated.
    assert.equal(report.passed, true);
    assert.deepEqual(report.failed, []);
  });

  it('the MH masks put every worker 0.01 BELOW its own floor, so one can demote it', () => {
    const input = gridInput({
      proposed: cfg(`${tableYaml(['wa', 'wb', 'wc'])}\n${scoringYaml('      wa: 0.2\n')}`),
    });
    const masks = gridMasks(input, ['wa', 'wb', 'wc']);

    // M0/M1 + one MU and one MH per table worker — the mask names ARE the
    // cellKey's mask segment, so this pins which cells exist.
    assert.deepEqual(
      masks.map((m) => m.name),
      ['M0', 'M1', 'MU(wa)', 'MU(wb)', 'MU(wc)', 'MH(wa)', 'MH(wb)', 'MH(wc)'],
    );
    // §2.6 pins `minHeadroom(w) - 0.01`: JUST under the floor, which is the
    // only thing that makes the scoring stage demote w on that mask (and so the
    // only thing that can exercise a `min-headroom` assertion at all). Every
    // other worker reads 1.0. A `+ 0.01` here would leave the whole suite green,
    // so this case is what gives the sign its teeth.
    assert.equal(masks[5].headroom.wa, 0.19);
    assert.ok((masks[6].headroom.wb as number) < 0.1, 'MH(wb) headroom must sit BELOW its floor');
    assert.equal(Number((masks[6].headroom.wb as number).toFixed(2)), 0.09);
    assert.deepEqual(masks[5].headroom, { wa: 0.19, wb: 1, wc: 1 });
    assert.deepEqual(
      Object.fromEntries(Object.entries(masks[6].headroom).map(([k, v]) => [k, typeof v === 'number' ? Number(v.toFixed(2)) : v])),
      { wa: 1, wb: 0.09, wc: 1 },
    );
    assert.deepEqual(masks[0].headroom, { wa: 'unknown', wb: 'unknown', wc: 'unknown' });
    assert.deepEqual(masks[1].headroom, { wa: 1, wb: 1, wc: 1 });
    // MU(w) is UNAVAILABLE for w and available for the rest.
    assert.deepEqual(masks[2].availability, { wa: false, wb: true, wc: true });
  });

  it('MH masks always exist: one per table worker after M0/M1/MU', () => {
    const input = gridInput({ proposed: cfg(`${tableYaml(['wa', 'wb', 'wc'])}\n${scoringYaml()}`) });
    assert.equal(gridMasks(input, ['wa', 'wb', 'wc']).length, 8);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G8 — the caps abort the run and block apply
// ══════════════════════════════════════════════════════════════════════════════
describe('G8: GRID_MAX_CELLS / GRID_MAX_MS abort the run', () => {
  it('aborted cells at the cap, and passed false', async () => {
    const report = await runPolicyGrid(gridInput({ caps: { maxCells: 10 } }));

    assert.equal(report.aborted, 'cells');
    assert.equal(report.passed, false);
    assert.equal(report.cells, 10);
  });

  it('aborted time when the clock runs past the cap', async () => {
    const t0 = NOW.getTime();
    let calls = 0;
    const report = await runPolicyGrid(
      gridInput({
        caps: { maxMs: 25 },
        nowMs: () => t0 + calls++ * 10,
      }),
    );

    assert.equal(report.aborted, 'time');
    assert.equal(report.passed, false);
    assert.ok(report.cells >= 1 && report.cells < 10, 'stops well before the cell cap');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G9 — no live state: the shadow sink means no file under PA_HOME is written
// ══════════════════════════════════════════════════════════════════════════════
describe('G9: the grid writes no file', () => {
  it('grows nothing under the temp PA_HOME and never creates the shadow path', async () => {
    const before = filesUnder(home);
    const report = await runPolicyGrid(gridInput());

    assert.equal(report.cells, 2280);
    assert.deepEqual(filesUnder(home), before, 'no file may appear under PA_HOME');
    assert.equal(
      existsSync(join(home, 'model-router-shadow.jsonl')),
      false,
      'the shadow path must not exist after a sink-backed run',
    );
  });
});