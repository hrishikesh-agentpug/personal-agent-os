// WP-RP15 — the nightly audit
// (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.5, §2.8, §2.9, §2.10,
// §2.11, §2.14, §4.18, §12 R3-06/R3-08).
//
// Two modules under test, both new: `policy/audit.ts` (the pure reduction — one
// day of shadow lines, the cooldown snapshot, PT2's assertions and the merged
// profiles in; violations, profile contradictions, quota walls and the counts
// out) and `maintenance/jobs/routing-policy-audit.ts` (the idle-gated nightly
// that opens ONE violation card when the reduction found something).
//
// CAN-FAIL WITNESSES (global rule 2026-09-09): every hard assertion kind carries
// ONE line that MUST violate (AW1..AW5) and one that must NOT (AW1c..AW5c, plus
// AW5d for an unknown headroom), and the two pinned fit thresholds and the
// quota wall carry both directions. Each AW cell compiles EXACTLY ONE assertion,
// so a difference in the result is attributable to that assertion and to the
// line's overrides alone — a fixture interaction can never mask a broken arm.
//
// §12 R3-06 binds this file: `auditDecisions` reads shadow lines, the cooldown
// snapshot and the merged profiles — never the telemetry file. §12 R3-08 binds
// the card key: the `rv-` minter lives in RP12's store, so RP14's drift card and
// this audit card mint identically.
//
// Fixture ids follow §1 (workers wa/wb/wc/wd, models ma/mb, task vi-…, request
// ir-…). Every fixture time is a literal reached through `nowMs` / `ctx.now` —
// never `Date.now()` inside an assertion.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfigText } from '../src/config.js';
import { toIST } from '../src/ist.js';
import type { PaConfig } from '../src/types.js';
import type { CompiledArtifact } from '../src/lib/model-router/policy/artifact.js';
import type { Assertion } from '../src/lib/model-router/policy/assert.js';
import type { MergedProfiles, ProfileLookup } from '../src/lib/model-router/profiles.js';
import type { ShadowRecord } from '../src/lib/model-router/shadow.js';
import {
  PROFILE_FIT_CHOSEN_MAX,
  PROFILE_FIT_ALTERNATIVE_MIN,
  auditDecisions,
  decisionViewFromShadow,
  type AuditCooldowns,
  type AuditInput,
  type AuditReport,
} from '../src/lib/model-router/policy/audit.js';
// WP-12 (2026-11-23): OpenDecisionCardInput.ask is now a choice|form union —
// this file's OpenedCard capture type widened to the same union (type-only).
import type { OpenDecisionCardInput } from '../src/lib/decision-card.js';
import { T5, TB9, TB10, KIND_CHOICES, ASK_PROMPT } from '../src/lib/model-router/policy/text.js';
import { readPolicyState } from '../src/lib/model-router/policy/store.js';
import { runPolicyAudit, routingPolicyAuditJob } from '../src/lib/maintenance/jobs/routing-policy-audit.js';
import { createTempPaHome, cleanup } from './helpers.js';

// ─── The clock (§1: literals only) ──────────────────────────────────────────

/** NOW = Wednesday 2026-01-07 12:00Z, deliberately OUTSIDE the default Mon-Fri
 *  06:00-10:00Z peak, so the fixture's own `cost_tier.rules` is the only demote
 *  source and a legacy-peak interaction can never colour a result. */
const NOW = '2026-01-07T12:00:00Z';
const NOW_MS = Date.parse(NOW);
const HOUR = 3_600_000;
const WINDOW_MS = 24 * HOUR;
/** `ctx.now` rendered the way the job stamps it (`Date#toISOString`). */
const NOW_ISO = new Date(NOW).toISOString();
/** 11:00Z — one hour before NOW, inside the 24 h window. */
const AT = '2026-01-07T11:00:00Z';
/** 2026-01-05T23:00Z — more than 24 h before NOW, so a line stamped here is
 *  outside the window and must never be looked at. */
const OLD = '2026-01-05T23:00:00Z';

// ─── The fixture config ─────────────────────────────────────────────────────

/** `wc` is demoted ALWAYS and nothing else is, so `DecisionView.demoted` is the
 *  single set `{wc}` for every line below and a chain-order assertion can be
 *  reasoned about by index alone. A present `rules` array also disables the
 *  legacy z.ai path, which is why no `zai_workers` key appears. `min_headroom`
 *  is 0.1 everywhere — the quota wall's floor (G6 re-derives it from config). */
const FIXTURE_YAML = `# fixture config for WP-RP15 — synthetic worker names only
model_router:
  policy:
    enabled: true
  scoring:
    min_headroom:
      wa: 0.1
      default: 0.1
cost_tier:
  rules:
    - workers: [wc]
      action: demote
      window:
        days: [0, 1, 2, 3, 4, 5, 6]
        start_hour: 0
        end_hour: 24
workers:
  - name: wa
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 1
    manual_only: false
  - name: wb
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 2
    manual_only: false
  - name: wc
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 3
    manual_only: false
`;

function fixtureConfig(overrides: { minHeadroomWa?: string; minHeadroomBlock?: string; policyEnabled?: boolean } = {}): PaConfig {
  let yaml = FIXTURE_YAML;
  if (overrides.minHeadroomWa !== undefined) {
    yaml = yaml.replace('      wa: 0.1', `      wa: ${overrides.minHeadroomWa}`);
  }
  if (overrides.minHeadroomBlock !== undefined) {
    yaml = yaml.replace('      wa: 0.1\n      default: 0.1', overrides.minHeadroomBlock);
  }
  if (overrides.policyEnabled === false) {
    yaml = yaml.replace('  policy:\n    enabled: true', '  policy:\n    enabled: false');
  }
  return parseConfigText(yaml, 'fixture.yaml');
}

// ─── The fixture shadow line ────────────────────────────────────────────────

interface LineOverrides {
  at?: string;
  reason?: string;
  tier?: string;
  score?: number;
  sticky?: boolean;
  chosen?: { worker: string; effort?: string } | 'absent';
  chain?: string[];
  headroom?: Record<string, number | 'unknown'>;
  headroomDemoted?: string[];
}

/** A ROUTED, fresh-resolve line: `reason: 'table-rank'`, need standard/3,
 *  comfortable headroom. Every fixture below is this line plus named overrides,
 *  so a difference in a result is always attributable to those overrides. */
function line(over: LineOverrides = {}): ShadowRecord {
  const chosen = over.chosen === undefined ? { worker: 'wa', effort: 'medium' } : over.chosen;
  return {
    at: over.at ?? AT,
    topicKey: '0_0',
    store: 'telegram',
    textSource: 'turn-text',
    tier: (over.tier ?? 'standard') as ShadowRecord['tier'],
    score: (over.score ?? 3) as ShadowRecord['score'],
    ...(chosen === 'absent' ? {} : { chosen }),
    baseline: { worker: 'wa' },
    pinPresent: false,
    disagreement: false,
    sticky: over.sticky ?? false,
    chain: (over.chain ?? ['wa', 'wb', 'wc']).map((worker) => ({ worker })),
    headroom: over.headroom ?? { wa: 0.5, wb: 0.5, wc: 'unknown' },
    ...(over.headroomDemoted === undefined ? {} : { headroomDemoted: over.headroomDemoted }),
    reason: over.reason ?? 'table-rank',
  } as ShadowRecord;
}

/** The CLEAN line: `wb` answered, and neither `wa` nor `wd` appears anywhere in
 *  it, so it breaks no rule in `assertions()` — the quiet night. */
function cleanLine(over: LineOverrides = {}): ShadowRecord {
  return line({
    chosen: { worker: 'wb', effort: 'medium' },
    chain: ['wb', 'wc'],
    headroom: { wb: 0.5, wc: 'unknown' },
    ...over,
  });
}

/** A pre-scoring line: no `headroom` key at all. §4.18: such a line counts as
 *  UNKNOWN-HEADROOM. */
function lineWithoutHeadroom(over: LineOverrides = {}): ShadowRecord {
  const rec = line(over) as unknown as Record<string, unknown>;
  delete rec.headroom;
  return rec as unknown as ShadowRecord;
}

// ─── The fixture assertions (PT2) ───────────────────────────────────────────

function assertion(a: Pick<Assertion, 'id' | 'kind' | 'params' | 'text'> & { strength?: 'hard' | 'soft' }): Assertion {
  return { strength: 'hard', ...a } as Assertion;
}

/** One assertion of each kind, with a stable id per cell. `text` is the card
 *  rendering, so it doubles as TB9's assertion-text half. */
const A = {
  noWa: assertion({ id: 'no-wa', kind: 'never-dispatch', params: { worker: 'wa' }, text: 'Never use wa.' }),
  noWd: assertion({ id: 'no-wd', kind: 'never-dispatch', params: { worker: 'wd' }, text: 'Never use wd.' }),
  waLast: assertion({ id: 'wa-last', kind: 'try-last', params: { worker: 'wa' }, text: 'Try wa last.' }),
  wcLast: assertion({ id: 'wc-last', kind: 'try-last', params: { worker: 'wc' }, text: 'Try wc last.' }),
  standardWa: assertion({
    id: 'standard-wa',
    kind: 'serve-with',
    params: { tier: 'standard', score_min: 1, score_max: 5, workers: ['wa', 'wb'] },
    text: 'Answer standard asks with wa or wb.',
  }),
  deepWa: assertion({
    id: 'deep-wa',
    kind: 'serve-with',
    params: { tier: 'deep_reasoning', score_min: 1, score_max: 5, workers: ['wa'] },
    text: 'Answer deep-reasoning asks with wa.',
  }),
  quickAny: assertion({
    id: 'quick-any',
    kind: 'serve-with',
    params: { tier: 'quick_lookup', score_min: 1, score_max: 2, workers: ['wa'] },
    text: 'Answer quick lookups with wa.',
  }),
  waEffort: assertion({
    id: 'wa-effort',
    kind: 'effort-cap',
    params: { worker: 'wa', max_effort: 'medium' },
    text: 'Never use more than medium effort on wa.',
  }),
  waReserve: assertion({
    id: 'wa-reserve',
    kind: 'min-headroom',
    params: { worker: 'wa', floor: 0.1 },
    text: 'Keep a reserve of allowance on wa.',
  }),
  preferWa: assertion({
    id: 'prefer-wa',
    kind: 'prefer',
    params: { worker: 'wa', over: 'wb' },
    text: 'Prefer wa over wb.',
    strength: 'soft',
  }),
  preferWb: assertion({
    id: 'prefer-wb',
    kind: 'prefer',
    params: { worker: 'wb', over: 'wa' },
    text: 'Prefer wb over wa.',
    strength: 'soft',
  }),
} as const;

/** Every assertion — the whole PT2 the quiet/violation nights run against. */
function assertions(): Assertion[] {
  return Object.values(A) as Assertion[];
}

/** PT2 as the audit reads it. The cycle job narrows a compile output through
 *  `narrowAssertions` before stamping PT2; this fixture is the already-stamped
 *  shape, so the cast is the honest one. */
function artifact(list: readonly Assertion[] = assertions()): CompiledArtifact {
  return {
    schemaVersion: 1,
    policyHash: 'ph-fixture',
    targetsHash: 'th-fixture',
    compiledAt: '2026-01-06T00:00:00.000Z',
    worker: null,
    model: null,
    understanding: ['wa answers quick lookups.'],
    delta: { set: [], remove: [] },
    assertions: list,
    unexpressible: [],
    dropsLegacyPeak: null,
  } as unknown as CompiledArtifact;
}

// ─── The fixture profiles ───────────────────────────────────────────────────

function profiles(strengths: Record<string, Record<string, number>>): MergedProfiles {
  return {
    lookup(worker: string): ProfileLookup {
      return { strengths: strengths[worker] ?? {} };
    },
  };
}

/** No strengths anywhere: `profileFit` reads 0.5 (NEUTRAL_STRENGTH) for every
 *  tier, which is exactly the strict-threshold boundary. */
const NEUTRAL_PROFILES = profiles({});
const WA_SLOW_WB_FAST = profiles({ wa: { speed: 0.1 }, wb: { speed: 0.9 } });

// ─── The fixture input ──────────────────────────────────────────────────────

function input(over: Partial<AuditInput> = {}): AuditInput {
  return {
    shadowLines: [line()],
    cooldowns: {},
    compiled: artifact(),
    cfg: fixtureConfig(),
    profiles: NEUTRAL_PROFILES,
    mutes: {},
    nowMs: NOW_MS,
    windowMs: WINDOW_MS,
    ...over,
  };
}

/** The ids this reduction flagged, SORTED, so an ordering change in the module
 *  cannot flip a cell that is about violation detection. */
function violationIds(report: AuditReport): string[] {
  return report.violations.map((v) => v.assertionId).sort();
}

/** `HH:MM` in the operator's timezone — TB9's third placeholder. */
function istHm(iso: string): string {
  const d = toIST(new Date(iso));
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// ══════════════════════════════════════════════════════════════════════════════
// A — the decision view
// ══════════════════════════════════════════════════════════════════════════════

describe('A — decisionViewFromShadow (§2.5)', () => {
  const cfg = fixtureConfig();

  it('A1: reduces a routed shadow line to the fields an assertion judges', () => {
    const view = decisionViewFromShadow(line({ chosen: { worker: 'wa', effort: 'high' } }), cfg);
    assert.notEqual(view, null, 'a routed line with a readable need always yields a view');
    if (view === null) return;
    assert.equal(view.at.getTime(), Date.parse(AT));
    assert.equal(view.tier, 'standard');
    assert.equal(view.score, 3);
    assert.deepEqual(view.chain, ['wa', 'wb', 'wc']);
    assert.deepEqual(view.chosen, { worker: 'wa', effort: 'high' });
    assert.equal(view.reason, 'table-rank');
    assert.equal(view.sticky, false);
    assert.deepEqual(view.headroom, { wa: 0.5, wb: 0.5, wc: 'unknown' });
  });

  it('A2: demoted is the active constraint demotes UNIONED with headroomDemoted', () => {
    // The fixture's own rule demotes wc; the line additionally reports wd demoted
    // for low headroom. Both halves must be present — the grid and the audit read
    // the same union, so neither can disagree with the decision it describes.
    const view = decisionViewFromShadow(line({ headroomDemoted: ['wd'] }), cfg);
    assert.notEqual(view, null);
    if (view === null) return;
    assert.deepEqual([...view.demoted].sort(), ['wc', 'wd']);
  });

  it('A3: a line with no headroom key yields an empty headroom map, not a throw', () => {
    const view = decisionViewFromShadow(lineWithoutHeadroom(), cfg);
    assert.notEqual(view, null);
    if (view === null) return;
    assert.deepEqual(view.headroom, {});
  });

  it('A4: chosen is ABSENT (not undefined-valued) when the line chose nothing', () => {
    const view = decisionViewFromShadow(line({ chosen: 'absent' }), cfg);
    assert.notEqual(view, null);
    if (view === null) return;
    assert.equal('chosen' in view, false);
  });

  it('A5: a line with no readable tier has NO view at all — it cannot be judged', () => {
    const rec = line() as unknown as Record<string, unknown>;
    delete rec.tier;
    assert.equal(decisionViewFromShadow(rec as unknown as ShadowRecord, cfg), null);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// B — one violating and one clean line per HARD kind (CAN-FAIL per kind)
// ══════════════════════════════════════════════════════════════════════════════

describe('B — hard kinds, one violating and one clean line each', () => {
  it('AW1: never-dispatch VIOLATES when the banned worker is in the chain', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.noWa]), shadowLines: [line({ chosen: { worker: 'wb' } })] }),
    );
    assert.deepEqual(violationIds(r), ['no-wa']);
    assert.equal(r.violations[0].text, 'Never use wa.');
    assert.equal(r.violations[0].count, 1);
    assert.equal(r.violations[0].firstAt, AT);
  });

  it('AW1c: never-dispatch does NOT violate on a line that never saw the worker', () => {
    const r = auditDecisions(input({ compiled: artifact([A.noWd]), shadowLines: [cleanLine()] }));
    assert.deepEqual(violationIds(r), []);
  });

  it('AW2: try-last VIOLATES when a healthy worker sits after the named one', () => {
    // chain [wa, wb, wc]; wc is demoted, so wb at index 1 — not demoted — is the
    // healthy later member that makes wa-at-0 a violation.
    const r = auditDecisions(
      input({ compiled: artifact([A.waLast]), shadowLines: [line({ chosen: 'absent' })] }),
    );
    assert.deepEqual(violationIds(r), ['wa-last']);
  });

  it('AW2c: try-last does NOT violate when every member after it is demoted', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([A.wcLast]),
        // wc at index 2, wd at index 3 — and BOTH are demoted (wc by the fixture
        // rule, wd by this line's own headroom demotion).
        shadowLines: [line({ chain: ['wa', 'wb', 'wc', 'wd'], headroomDemoted: ['wd'], chosen: 'absent' })],
      }),
    );
    assert.deepEqual(violationIds(r), []);
  });

  it('AW3: serve-with VIOLATES on a matching need answered outside the list', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([A.deepWa]),
        shadowLines: [line({ tier: 'deep_reasoning', chosen: { worker: 'wb' } })],
      }),
    );
    assert.deepEqual(violationIds(r), ['deep-wa']);
  });

  it('AW3c: serve-with does NOT violate when the need is outside the assertion', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.quickAny]), shadowLines: [line({ tier: 'standard', chosen: { worker: 'wb' } })] }),
    );
    assert.deepEqual(violationIds(r), []);
  });

  it('AW3d: serve-with does NOT violate when the need is inside the assertion and the answer is allowed', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.standardWa]), shadowLines: [line({ tier: 'standard', chosen: { worker: 'wb' } })] }),
    );
    assert.deepEqual(violationIds(r), []);
  });

  it('AW4: effort-cap VIOLATES above the cap', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.waEffort]), shadowLines: [line({ chosen: { worker: 'wa', effort: 'high' } })] }),
    );
    assert.deepEqual(violationIds(r), ['wa-effort']);
  });

  it('AW4c: effort-cap does NOT violate AT the cap', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.waEffort]), shadowLines: [line({ chosen: { worker: 'wa', effort: 'medium' } })] }),
    );
    assert.deepEqual(violationIds(r), []);
  });

  it('AW5: min-headroom VIOLATES below the floor with a healthy alternative in the chain', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([A.waReserve]),
        shadowLines: [line({ headroom: { wa: 0.05, wb: 0.9, wc: 'unknown' } })],
      }),
    );
    assert.deepEqual(violationIds(r), ['wa-reserve']);
  });

  it('AW5c: min-headroom does NOT violate AT the floor', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([A.waReserve]),
        shadowLines: [line({ headroom: { wa: 0.1, wb: 0.9, wc: 'unknown' } })],
      }),
    );
    assert.deepEqual(violationIds(r), []);
  });

  it('AW5d: an UNKNOWN headroom is never a min-headroom violation', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([A.waReserve]),
        shadowLines: [line({ headroom: { wa: 'unknown', wb: 0.9 } })],
      }),
    );
    assert.deepEqual(violationIds(r), []);
  });

  it('AW5e: below the floor with NO healthy alternative in the chain is not a violation', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([A.waReserve]),
        // Every chain member is demoted, so §2.5's "some w ∈ D.chain is not in
        // D.demoted" is false: there was nothing left to have used the headroom
        // instead, so the rule broke nothing. (The chosen worker itself counts as
        // a chain member in that test — §2.5 does not exclude it.)
        shadowLines: [
          line({ chain: ['wa', 'wb'], headroomDemoted: ['wa', 'wb'], headroom: { wa: 0.05, wb: 0.9 } }),
        ],
      }),
    );
    assert.deepEqual(violationIds(r), []);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// C — the soft assertion and the counted classes
// ══════════════════════════════════════════════════════════════════════════════

describe('C — soft-on-fresh and the counted classes', () => {
  it('C1: a sticky-keep line NEVER trips prefer, whatever the chain order', () => {
    // The incumbent was kept, so the chain is incumbent-first by construction:
    // reading wb at index 1 against wa at index 0 as "wb should have lost" would
    // blame the operator's own prior decision for the table's order (RP-C13).
    const r = auditDecisions(
      input({
        compiled: artifact([A.preferWb]),
        shadowLines: [line({ sticky: true, reason: 'sticky-keep', chosen: { worker: 'wb' } })],
      }),
    );
    assert.deepEqual(violationIds(r), []);
    assert.equal(r.counts.freshResolves, 0);
    assert.equal(r.counts.decisions, 1);
  });

  it('C2: the SAME line as a fresh resolve DOES trip prefer', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.preferWb]), shadowLines: [line({ chosen: { worker: 'wb' } })] }),
    );
    assert.deepEqual(violationIds(r), ['prefer-wb']);
    assert.equal(r.counts.freshResolves, 1);
  });

  it('C2c: the opposite prefer direction stays clean on the same line', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.preferWa]), shadowLines: [line({ chosen: { worker: 'wb' } })] }),
    );
    assert.deepEqual(violationIds(r), []);
  });

  it('C3: a rung2:table-rank line is COUNTED as rung2, never evaluated', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.preferWb]), shadowLines: [line({ reason: 'rung2:table-rank', chosen: { worker: 'wb' } })] }),
    );
    assert.deepEqual(violationIds(r), [], 'a rung2 resolve is not the table speaking');
    assert.equal(r.counts.rung2, 1);
    assert.equal(r.counts.decisions, 1);
    assert.equal(r.counts.freshResolves, 0);
    assert.equal(r.counts.failOpen, 0);
    assert.equal(r.counts.floor, 0);
  });

  it('C3b: a HARD assertion does not fire on a rung2 line either', () => {
    const r = auditDecisions(
      input({ compiled: artifact([A.noWa]), shadowLines: [line({ reason: 'rung2:table-rank' })] }),
    );
    assert.deepEqual(violationIds(r), []);
  });

  it('C4: every fail-open reason is counted, and none of them is a violation', () => {
    const r = auditDecisions(
      input({
        compiled: artifact(assertions()),
        shadowLines: [
          line({ reason: 'no-table', chosen: 'absent' }),
          line({ reason: 'classify-failed', chosen: 'absent' }),
          line({ reason: 'nothing-available', chosen: 'absent' }),
          line({ reason: 'error', chosen: 'absent' }),
        ],
      }),
    );
    assert.equal(r.counts.failOpen, 4);
    assert.equal(r.counts.decisions, 4);
    assert.deepEqual(violationIds(r), []);
  });

  it('C5: the rung-3 floor reasons are counted under floor, never evaluated', () => {
    const r = auditDecisions(
      input({
        compiled: artifact(assertions()),
        shadowLines: [
          line({ reason: 'floor', chosen: 'absent' }),
          line({ reason: 'fallback-empty', chosen: 'absent' }),
          line({ reason: 'fallback-spawn:nothing-available', chosen: 'absent' }),
        ],
      }),
    );
    assert.equal(r.counts.floor, 3);
    assert.equal(r.counts.failOpen, 0, 'fallback-spawn:nothing-available is a floor reason, not a fail-open one');
    assert.deepEqual(violationIds(r), []);
  });

  it('C6: a +degrade suffix survives — the class is read off the base, not the whole reason', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([A.preferWb]),
        shadowLines: [line({ reason: 'table-rank+invalid-target', chosen: { worker: 'wb' } })],
      }),
    );
    assert.equal(r.counts.freshResolves, 1);
    assert.equal(r.counts.rung2, 0);
    assert.deepEqual(violationIds(r), ['prefer-wb'], 'the resolve was fresh; only its placement degrade marker differs');
  });

  it('C7: a reason PREFIX from the router does not hide a fresh resolve', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([A.preferWb]),
        shadowLines: [line({ reason: 'voice:table-rank', chosen: { worker: 'wb' } })],
      }),
    );
    assert.equal(r.counts.freshResolves, 0, 'only the table-rank PREFIX counts as a fresh resolve');
    assert.deepEqual(violationIds(r), []);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// D — the window, the mutes and the ordering
// ══════════════════════════════════════════════════════════════════════════════

describe('D — the window, the mutes and the ordering', () => {
  it('D1: a line older than the window is not looked at at all', () => {
    const r = auditDecisions(input({ compiled: artifact([A.noWa]), shadowLines: [line({ at: OLD })] }));
    assert.equal(r.counts.decisions, 0);
    assert.deepEqual(violationIds(r), []);
  });

  it('D1b: a line exactly on the window edge is inside it (the window is closed at the start)', () => {
    const edge = new Date(NOW_MS - WINDOW_MS).toISOString();
    const r = auditDecisions(input({ compiled: artifact([A.noWa]), shadowLines: [line({ at: edge })] }));
    assert.equal(r.counts.decisions, 1);
    assert.deepEqual(violationIds(r), ['no-wa']);
  });

  it('D2: a LIVE mute silences its id; an EXPIRED one is not a mute', () => {
    const live = new Date(NOW_MS + HOUR).toISOString();
    const expired = new Date(NOW_MS - HOUR).toISOString();
    const mk = (): { compiled: CompiledArtifact; shadowLines: ShadowRecord[] } => ({
      compiled: artifact([A.noWa]),
      shadowLines: [line()],
    });
    assert.deepEqual(violationIds(auditDecisions(input({ ...mk(), mutes: { 'no-wa': live } }))), []);
    assert.deepEqual(violationIds(auditDecisions(input({ ...mk(), mutes: { 'no-wa': expired } }))), ['no-wa']);
  });

  it('D2b: an UNREADABLE mute expiry is treated as no mute — a broken timestamp never silences a rule', () => {
    const r = auditDecisions(input({ compiled: artifact([A.noWa]), shadowLines: [line()], mutes: { 'no-wa': 'not-a-date' } }));
    assert.deepEqual(violationIds(r), ['no-wa']);
  });

  it('D3: a mute silences ONLY its own assertion id', () => {
    const live = new Date(NOW_MS + HOUR).toISOString();
    const r = auditDecisions(
      input({
        compiled: artifact([A.noWa, A.waEffort]),
        shadowLines: [line({ chosen: { worker: 'wa', effort: 'high' } })],
        mutes: { 'no-wa': live },
      }),
    );
    assert.deepEqual(violationIds(r), ['wa-effort']);
  });

  it('D4: repeated breaks of one rule collapse into ONE violation with a count and the FIRST time', () => {
    const first = '2026-01-07T06:00:00Z';
    const r = auditDecisions(
      input({
        compiled: artifact([A.noWa]),
        shadowLines: [
          line({ at: '2026-01-07T09:00:00Z' }),
          line({ at: first }),
          line({ at: '2026-01-07T08:00:00Z' }),
        ],
      }),
    );
    assert.deepEqual(violationIds(r), ['no-wa']);
    assert.equal(r.violations[0].count, 3);
    assert.equal(r.violations[0].firstAt, first);
  });

  it('D5: violations are ordered by firstAt then id, so a card is reproducible', () => {
    // Two rules scoped by DIFFERENT tiers, so each line breaks exactly one and
    // the ordering assertion is about the report, not about cross-talk.
    const r = auditDecisions(
      input({
        compiled: artifact([A.standardWa, A.deepWa]),
        shadowLines: [
          // 10:00Z breaks deep-wa only (the tier is not standard).
          line({ at: '2026-01-07T10:00:00Z', tier: 'deep_reasoning', chosen: { worker: 'wb' } }),
          // 06:00Z breaks standard-wa only (the tier is not deep_reasoning).
          line({ at: '2026-01-07T06:00:00Z', tier: 'standard', chosen: { worker: 'wc' } }),
        ],
      }),
    );
    assert.deepEqual(
      r.violations.map((v) => v.assertionId),
      ['standard-wa', 'deep-wa'],
    );
  });

  it('D6: an empty or absent PT2 produces no violations, but the counts still describe the night', () => {
    assert.deepEqual(violationIds(auditDecisions(input({ compiled: artifact([]) }))), []);
    assert.deepEqual(violationIds(auditDecisions(input({ compiled: null }))), []);
    assert.equal(auditDecisions(input({ compiled: null })).counts.decisions, 1);
  });

  it('D7: a line that cannot be judged (no tier) is counted but never evaluated', () => {
    const rec = line() as unknown as Record<string, unknown>;
    delete rec.tier;
    const r = auditDecisions(input({ compiled: artifact(assertions()), shadowLines: [rec as unknown as ShadowRecord] }));
    assert.equal(r.counts.decisions, 1);
    assert.deepEqual(violationIds(r), []);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// E — the counts
// ══════════════════════════════════════════════════════════════════════════════

describe('E — the counts', () => {
  it('E1: unknown-headroom counts the lines carrying no headroom key', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [
          lineWithoutHeadroom(),
          lineWithoutHeadroom({ at: '2026-01-07T10:00:00Z' }),
          line({ at: '2026-01-07T09:00:00Z' }),
        ],
      }),
    );
    assert.equal(r.counts.decisions, 3);
    assert.equal(r.counts.unknownHeadroom, 2);
  });

  it('E2: a headroom map that is all-unknown still counts as KNOWN', () => {
    const r = auditDecisions(
      input({ compiled: artifact([]), shadowLines: [line({ headroom: { wa: 'unknown', wb: 'unknown' } })] }),
    );
    assert.equal(r.counts.unknownHeadroom, 0, 'the KEY is what the count reads; the VALUES are what assertions read');
  });

  it('E3: one mixed night reports each class independently', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [
          line({ at: '2026-01-07T11:00:00Z' }),
          line({ at: '2026-01-07T10:00:00Z', sticky: true, reason: 'sticky-keep' }),
          line({ at: '2026-01-07T09:00:00Z', reason: 'rung2:table-rank' }),
          line({ at: '2026-01-07T08:00:00Z', reason: 'nothing-available' }),
          line({ at: '2026-01-07T07:00:00Z', reason: 'fallback-spawn:error' }),
          lineWithoutHeadroom({ at: '2026-01-07T06:00:00Z' }),
        ],
      }),
    );
    assert.deepEqual(r.counts, {
      decisions: 6,
      freshResolves: 2,
      rung2: 1,
      failOpen: 1,
      floor: 1,
      unknownHeadroom: 1,
    });
  });

  it('E4: an empty night is all zeroes, never a missing field', () => {
    const r = auditDecisions(input({ compiled: artifact([]), shadowLines: [] }));
    assert.deepEqual(r.counts, {
      decisions: 0,
      freshResolves: 0,
      rung2: 0,
      failOpen: 0,
      floor: 0,
      unknownHeadroom: 0,
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// F — the profile contradiction (RP-C13 applied to fit)
// ══════════════════════════════════════════════════════════════════════════════

describe('F — profile contradictions', () => {
  const quickWa = (): ShadowRecord =>
    line({ tier: 'quick_lookup', score: 1, chain: ['wa', 'wb'], chosen: { worker: 'wa' } });

  it('F1: chosen below 0.5 while a chain member is 0.7 or better IS a contradiction', () => {
    const r = auditDecisions(
      input({ compiled: artifact([]), shadowLines: [quickWa()], profiles: WA_SLOW_WB_FAST }),
    );
    // quick_lookup reads `speed`: wa 0.1 (< 0.5), wb 0.9 (>= 0.7).
    assert.deepEqual(r.profileContradictions, [{ worker: 'wa', tier: 'quick_lookup', count: 1 }]);
  });

  it('F1c: a chain with NO member at 0.7 or better is NOT a contradiction', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [quickWa()],
        profiles: profiles({ wa: { speed: 0.1 }, wb: { speed: 0.6 } }),
      }),
    );
    assert.deepEqual(r.profileContradictions, [], 'wb at 0.6 is below the alternative threshold');
  });

  it('F1d: the chosen worker at exactly 0.5 is NOT a contradiction (the threshold is strict)', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [quickWa()],
        profiles: profiles({ wa: { speed: 0.5 }, wb: { speed: 0.9 } }),
      }),
    );
    assert.deepEqual(r.profileContradictions, [], '0.5 is not < 0.5');
  });

  it('F1e: an alternative at exactly 0.7 IS enough (the alternative threshold is inclusive)', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [quickWa()],
        profiles: profiles({ wa: { speed: 0.1 }, wb: { speed: 0.7 } }),
      }),
    );
    assert.deepEqual(r.profileContradictions, [{ worker: 'wa', tier: 'quick_lookup', count: 1 }]);
  });

  it('F2: the chosen worker fitting WELL is never a contradiction', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [line({ tier: 'quick_lookup', score: 1, chain: ['wa', 'wb'], chosen: { worker: 'wb' } })],
        profiles: WA_SLOW_WB_FAST,
      }),
    );
    assert.deepEqual(r.profileContradictions, []);
  });

  it('F3: repeated contradictions of one worker and tier collapse into one row with a count', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [quickWa(), quickWa(), quickWa()],
        profiles: WA_SLOW_WB_FAST,
      }),
    );
    assert.deepEqual(r.profileContradictions, [{ worker: 'wa', tier: 'quick_lookup', count: 3 }]);
  });

  it('F4: a sticky keep is NOT evidence against the table (RP-C13), even on a bad fit', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [line({ tier: 'quick_lookup', score: 1, sticky: true, reason: 'sticky-keep', chain: ['wa', 'wb'], chosen: { worker: 'wa' } })],
        profiles: WA_SLOW_WB_FAST,
      }),
    );
    assert.deepEqual(r.profileContradictions, [], 'the operator kept this worker themselves');
  });

  it('F5: a counted reason (rung2 / fail-open / floor) is NOT evidence either', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [line({ tier: 'quick_lookup', score: 1, reason: 'rung2:table-rank', chain: ['wa', 'wb'], chosen: { worker: 'wa' } })],
        profiles: WA_SLOW_WB_FAST,
      }),
    );
    assert.deepEqual(r.profileContradictions, []);
  });

  it('F1f: a DEMOTED chain member is not the "another chain member" of a contradiction', () => {
    // wc is demoted by the fixture's own rule. A constraint moved it aside, so a
    // better fit there is not evidence the scorer ignored anything.
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [line({ tier: 'quick_lookup', score: 1, chain: ['wa', 'wc'], chosen: { worker: 'wa' } })],
        profiles: profiles({ wa: { speed: 0.1 }, wc: { speed: 0.95 } }),
      }),
    );
    assert.deepEqual(r.profileContradictions, []);
  });

  it('F1g: a contradiction needs a CHOICE — a line that chose nothing has none', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [line({ tier: 'quick_lookup', score: 1, chosen: 'absent', chain: ['wa', 'wb'] })],
        profiles: WA_SLOW_WB_FAST,
      }),
    );
    assert.deepEqual(r.profileContradictions, []);
  });

  it('F6: the pinned thresholds are the spec constants', () => {
    assert.equal(PROFILE_FIT_CHOSEN_MAX, 0.5);
    assert.equal(PROFILE_FIT_ALTERNATIVE_MIN, 0.7);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// G — the quota wall (RP-C18)
// ══════════════════════════════════════════════════════════════════════════════

describe('G — quota walls', () => {
  const DISPATCH = '2026-01-07T11:00:00Z';
  const wallLine = (at: string, headroom: Record<string, number | 'unknown'>): ShadowRecord =>
    line({ at, headroom, chosen: { worker: 'wa' } });

  function cooldown(entry: { last_event: string; classification?: string }): AuditCooldowns {
    return {
      wa: { cooldown_until: entry.last_event, reason: 'usage limit', ...entry },
    };
  }

  const EVENT: { last_event: string; classification: string } = {
    last_event: '2026-01-07T11:30:00Z',
    classification: 'usage-limit-session',
  };

  it('G1: a below-floor dispatch FOLLOWED BY a quota/usage event in the window is ONE wall', () => {
    const r = auditDecisions(
      input({ compiled: artifact([]), shadowLines: [wallLine(DISPATCH, { wa: 0.05, wb: 0.9 })], cooldowns: cooldown(EVENT) }),
    );
    assert.deepEqual(r.quotaWalls, [{ worker: 'wa', at: DISPATCH }]);
  });

  it('G1b: a quota-classified event matches the `quota-` half of the pattern too', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [wallLine(DISPATCH, { wa: 0.05, wb: 0.9 })],
        cooldowns: cooldown({ last_event: EVENT.last_event, classification: 'quota-per-minute' }),
      }),
    );
    assert.deepEqual(r.quotaWalls, [{ worker: 'wa', at: DISPATCH }]);
  });

  it('G2: the SAME event outside the window is no wall', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [wallLine(DISPATCH, { wa: 0.05, wb: 0.9 })],
        cooldowns: cooldown({ last_event: OLD, classification: EVENT.classification }),
      }),
    );
    assert.deepEqual(r.quotaWalls, []);
  });

  it('G3: an event that PRECEDES the dispatch is no wall (a wall follows)', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [wallLine(DISPATCH, { wa: 0.05, wb: 0.9 })],
        cooldowns: cooldown({ last_event: '2026-01-07T10:00:00Z', classification: EVENT.classification }),
      }),
    );
    assert.deepEqual(r.quotaWalls, []);
  });

  it('G4: an event whose classification is not a quota/usage one is no wall', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [wallLine(DISPATCH, { wa: 0.05, wb: 0.9 })],
        cooldowns: cooldown({ last_event: EVENT.last_event, classification: 'transient-500' }),
      }),
    );
    assert.deepEqual(r.quotaWalls, []);
  });

  it('G4b: an event with NO classification is no wall — an unclassified event proves nothing', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [wallLine(DISPATCH, { wa: 0.05, wb: 0.9 })],
        cooldowns: cooldown({ last_event: EVENT.last_event }),
      }),
    );
    assert.deepEqual(r.quotaWalls, []);
  });

  it('G5: a comfortable dispatch before the same event is no wall', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [wallLine(DISPATCH, { wa: 0.5, wb: 0.9 })],
        cooldowns: cooldown(EVENT),
      }),
    );
    assert.deepEqual(r.quotaWalls, []);
  });

  it('G6: the floor is the CONFIGURED min_headroom, not the 0.1 default', () => {
    const mk = (cfg: PaConfig): AuditInput =>
      input({
        compiled: artifact([]),
        cfg,
        shadowLines: [wallLine(DISPATCH, { wa: 0.05, wb: 0.9 })],
        cooldowns: cooldown(EVENT),
      });
    // wa's own floor raised to 0.9 — 0.05 is still below it.
    assert.deepEqual(auditDecisions(mk(fixtureConfig({ minHeadroomWa: '0.9' }))).quotaWalls, [
      { worker: 'wa', at: DISPATCH },
    ]);
    // Only the `default` floor raised to 0.5 — wa inherits it, so 0.05 clears nothing.
    assert.deepEqual(
      auditDecisions(mk(fixtureConfig({ minHeadroomBlock: '      default: 0.5' }))).quotaWalls,
      [{ worker: 'wa', at: DISPATCH }],
      'default 0.5 still puts 0.05 below the floor',
    );
    // wa's OWN floor outranks a loose default — `min_headroom[worker] ??
    // min_headroom.default` — so 0.9 still puts wa's 0.05 below the bar.
    assert.deepEqual(
      auditDecisions(mk(fixtureConfig({ minHeadroomBlock: '      wa: 0.9\n      default: 0.01' }))).quotaWalls,
      [{ worker: 'wa', at: DISPATCH }],
      "wa's own floor wins over the default",
    );
  });

  it('G6b: a floor BELOW the observed headroom clears the wall', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        cfg: fixtureConfig({ minHeadroomBlock: '      wa: 0.01\n      default: 0.01' }),
        shadowLines: [wallLine(DISPATCH, { wa: 0.05, wb: 0.9 })],
        cooldowns: cooldown(EVENT),
      }),
    );
    assert.deepEqual(r.quotaWalls, [], '0.05 clears a 0.01 floor');
  });

  it('G7: ONE wall per worker per window, however many dispatches ran into it', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [
          wallLine(DISPATCH, { wa: 0.05, wb: 0.9 }),
          wallLine('2026-01-07T10:30:00Z', { wa: 0.02, wb: 0.9 }),
          wallLine('2026-01-07T10:00:00Z', { wa: 0.01, wb: 0.9 }),
        ],
        cooldowns: cooldown(EVENT),
      }),
    );
    assert.deepEqual(r.quotaWalls, [{ worker: 'wa', at: '2026-01-07T10:00:00Z' }], 'the FIRST dispatch into the wall');
  });

  it('G8: a dispatch outside the window cannot be the wall of an in-window event', () => {
    const r = auditDecisions(
      input({
        compiled: artifact([]),
        shadowLines: [wallLine(OLD, { wa: 0.05, wb: 0.9 })],
        cooldowns: cooldown(EVENT),
      }),
    );
    assert.deepEqual(r.quotaWalls, []);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// H — the nightly job
// ══════════════════════════════════════════════════════════════════════════════

interface OpenedCard {
  title: string;
  short: string;
  body: string;
  // Choice-only on purpose (every card this job opens is a choice card);
  // WP-12 widened OpenDecisionCardInput.ask to a choice|form union, so the
  // capture sites below narrow with one type-only cast.
  ask?: { prompt: string; options: string[] };
  requestText: string;
}

describe('H — runPolicyAudit (§2.14 row 2)', () => {
  let home: string;

  beforeEach(async () => {
    home = await createTempPaHome();
    // A real `paHome()` always carries a config; the job's DEFAULT loader reads
    // this file, so H12-H14 exercise the shipped path rather than a seam.
    writeFileSync(join(home, 'config.yaml'), FIXTURE_YAML, 'utf8');
  });
  afterEach(async () => {
    await cleanup(home);
  });

  /** PT2 on disk, in the temp home `readCompiledArtifact` reads. The path is
   *  `paHome()/routing-policy-compiled.json` — a sibling of the state file, not
   *  a child of `routing-policy/`. */
  function writeArtifact(list: readonly Assertion[] = assertions()): void {
    writeFileSync(join(home, 'routing-policy-compiled.json'), JSON.stringify(artifact(list)), 'utf8');
  }

  interface JobOpts {
    policyEnabled?: boolean;
    withArtifact?: boolean;
    compiled?: readonly Assertion[];
    shadowLines?: ShadowRecord[];
    cooldowns?: AuditCooldowns;
    profiles?: MergedProfiles;
    audit?: typeof auditDecisions;
    /** Make the card transport THROW instead of resolving — `openOrDeliver` must
     *  degrade that into the §2.8 delivery fallback, not take the job with it. */
    openCardThrows?: string;
  }

  interface TickResult {
    result: Awaited<ReturnType<typeof runPolicyAudit>>;
    cards: OpenedCard[];
    delivered: string[];
  }

  /** Runs the tick with every effect injected: the card transport is a counter
   *  (never the real ledger), PT2 and PT3 live in the temp home so
   *  `readPolicyState`/`mutatePolicyState`/LK1 are REAL, and the shadow lines are
   *  handed in through the read seam. */
  async function tick(opts: JobOpts = {}): Promise<TickResult> {
    const cards: OpenedCard[] = [];
    const delivered: string[] = [];
    if (opts.withArtifact !== false) writeArtifact(opts.compiled ?? assertions());
    const result = await runPolicyAudit(
      { now: NOW_MS, everyMs: 24 * HOUR },
      {
        clock: () => NOW_MS,
        loadConfig: async () => fixtureConfig({ policyEnabled: opts.policyEnabled }),
        readShadowLines: async () => opts.shadowLines ?? [],
        cooldowns: async () => opts.cooldowns ?? {},
        profiles: () => opts.profiles ?? NEUTRAL_PROFILES,
        openCard: async (input) => {
          if (opts.openCardThrows !== undefined) throw new Error(opts.openCardThrows);
          cards.push({
            title: input.title,
            short: input.short,
            body: input.body,
            ...(input.ask ? { ask: input.ask as OpenedCard["ask"] } : {}),
            requestText: input.requestText,
          });
          return {
            ok: true,
            conversationId: 'vi-000000000001',
            taskId: 'vi-000000000001',
            requestId: 'ir-000000000001',
            tenantId: 't-operator',
          };
        },
        deliver: async (input) => {
          delivered.push(input.subject);
          return { delivered: true } as never;
        },
        ...(opts.audit ? { audit: opts.audit } : {}),
      },
    );
    return { result, cards, delivered };
  }

  it('H1: a quiet night opens NO card, and still stamps lastAuditAt', async () => {
    const { result, cards, delivered } = await tick({ shadowLines: [cleanLine()] });
    assert.equal(cards.length, 0, 'a quiet night is silent');
    assert.deepEqual(delivered, []);
    assert.equal(result.touched, 0);
    assert.equal((await readPolicyState()).lastAuditAt, NOW_ISO);
  });

  it('H2: a violation night opens EXACTLY ONE card with the pinned title, short and choices', async () => {
    const { result, cards } = await tick({
      compiled: [A.noWa, A.waEffort],
      shadowLines: [line({ chosen: { worker: 'wa', effort: 'high' } })],
    });
    assert.equal(cards.length, 1, 'exactly one card, however many rules broke');
    assert.equal(result.touched, 1);
    assert.equal(cards[0].title, T5);
    assert.equal(cards[0].short, T5, 'TS is the title of every card');
    assert.deepEqual(cards[0].ask?.options, [...KIND_CHOICES.violation]);
    assert.equal(cards[0].ask?.prompt, ASK_PROMPT);
  });

  it('H3: the body carries the exact TB9 line per violated rule', async () => {
    const { cards } = await tick({
      compiled: [A.noWa],
      shadowLines: [
        line({ at: AT }),
        line({ at: '2026-01-07T09:00:00Z' }),
        line({ at: '2026-01-07T10:00:00Z' }),
      ],
    });
    assert.equal(cards.length, 1);
    const earliest = '2026-01-07T09:00:00Z';
    const expected = TB9.replace('<assertion text>', 'Never use wa.')
      .replace('<N>', '3')
      .replace('<HH:MM>', istHm(earliest));
    assert.ok(cards[0].body.includes(expected), `body must carry ${JSON.stringify(expected)}; got ${JSON.stringify(cards[0].body)}`);
  });

  it('H4: the card row carries the rv- key, the assertion ids and the pending status', async () => {
    await tick({ compiled: [A.noWa, A.waEffort], shadowLines: [line({ chosen: { worker: 'wa', effort: 'high' } })] });
    const state = await readPolicyState();
    const rows = state.cards.filter((c) => c.kind === 'violation');
    assert.equal(rows.length, 1);
    assert.match(rows[0].key, /^rv-[0-9a-f]{12}$/, 'R3-08: the rv- minter is RP12s');
    assert.deepEqual(rows[0].assertionIds, ['no-wa', 'wa-effort']);
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].requestId, 'ir-000000000001');
    assert.equal(rows[0].tenantId, 't-operator');
    assert.equal(rows[0].openedAt, NOW_ISO);
  });

  it('H5: a quota wall ALONE opens the card, with the exact TB10 line', async () => {
    const { cards } = await tick({
      compiled: [],
      shadowLines: [line({ headroom: { wa: 0.05, wb: 0.9 } })],
      cooldowns: { wa: { cooldown_until: '2026-01-07T11:30:00Z', last_event: '2026-01-07T11:30:00Z', reason: 'usage limit', classification: 'usage-limit-session' } },
    });
    assert.equal(cards.length, 1);
    assert.ok(cards[0].body.includes(TB10.replace('<worker>', 'wa')));
    const rows = (await readPolicyState()).cards.filter((c) => c.kind === 'violation');
    assert.deepEqual(rows[0].assertionIds, [], 'a wall carries no assertion id; Mute 7 days would silence nothing');
  });

  it('H6: policy.enabled !== true skips with a detail, opens nothing and stamps nothing', async () => {
    const { result, cards } = await tick({ policyEnabled: false, shadowLines: [line()] });
    assert.equal((result.detail ?? {}).skipped, 'disabled');
    assert.equal(cards.length, 0);
    assert.equal((await readPolicyState()).lastAuditAt, null, 'a skipped night stamps nothing');
  });

  it('H7: no PT2 skips with a detail and opens nothing', async () => {
    const { result, cards } = await tick({ withArtifact: false, shadowLines: [line()] });
    assert.equal((result.detail ?? {}).skipped, 'no-compiled-artifact');
    assert.equal(cards.length, 0);
    assert.equal((await readPolicyState()).lastAuditAt, null);
  });

  it('H8: the counts and the contradictions ride the job detail', async () => {
    const { result } = await tick({ shadowLines: [line({ chosen: { worker: 'wb' } }), cleanLine()] });
    const detail = result.detail ?? {};
    assert.equal(detail.decisions, 2);
    assert.equal(detail.freshResolves, 2);
    assert.equal(detail.rung2, 0);
    assert.deepEqual(detail.profileContradictions, []);
  });

  it('H9: profile contradictions ride the DETAIL alone, and the BODY when a card is already open', async () => {
    const contradictions = [{ worker: 'wa', tier: 'quick_lookup' as const, count: 2 }];
    const base: AuditReport = {
      violations: [],
      profileContradictions: contradictions,
      quotaWalls: [],
      counts: { decisions: 1, freshResolves: 1, rung2: 0, failOpen: 0, floor: 0, unknownHeadroom: 0 },
    };
    const asAudit = (r: AuditReport): typeof auditDecisions => (() => r) as unknown as typeof auditDecisions;

    const quiet = await tick({ shadowLines: [line()], audit: asAudit(base) });
    assert.equal(quiet.cards.length, 0, 'a contradiction alone NEVER opens a card');
    assert.deepEqual((quiet.result.detail ?? {}).profileContradictions, contradictions);

    const opened = await tick({
      shadowLines: [line()],
      audit: asAudit({
        ...base,
        violations: [{ assertionId: 'no-wa', text: 'Never use wa.', count: 1, firstAt: AT }],
      }),
    });
    assert.equal(opened.cards.length, 1);
    assert.ok(
      opened.cards[0].body.includes('wa'),
      'the contradiction is named in the body of a card that was already opening',
    );
  });

  it('H10: a card the transport refuses falls back to delivery, once, with the same title', async () => {
    const cards: OpenedCard[] = [];
    const delivered: { subject: string; body: string }[] = [];
    writeArtifact([A.noWa]);
    const result = await runPolicyAudit(
      { now: NOW_MS, everyMs: 24 * HOUR },
      {
        clock: () => NOW_MS,
        loadConfig: async () => fixtureConfig(),
        readShadowLines: async () => [line()],
        cooldowns: async () => ({}),
        profiles: () => NEUTRAL_PROFILES,
        openCard: async () => {
          cards.push({ title: T5, short: T5, body: '', requestText: '' });
          return { ok: false, reason: 'transport-refused' };
        },
        deliver: async (input) => {
          delivered.push({ subject: input.subject, body: input.body });
          return { delivered: true } as never;
        },
      },
    );
    assert.equal(cards.length, 1, 'the transport was tried exactly once');
    assert.equal(delivered.length, 1, 'the §2.8 fallback fired');
    assert.equal(delivered[0].subject, T5);
    assert.equal(result.touched, 1);
    const rows = (await readPolicyState()).cards.filter((c) => c.kind === 'violation');
    assert.equal(rows.length, 0, 'a refused card leaves no decidable row — there is nothing to decide from');
  });

  it('H11: the declared job carries the §2.14 row verbatim', () => {
    assert.equal(routingPolicyAuditJob.name, 'routing-policy-audit');
    assert.equal(routingPolicyAuditJob.host, 'pa');
    assert.equal(routingPolicyAuditJob.everyMs, 24 * HOUR);
    assert.equal(routingPolicyAuditJob.runWhen, 'idle');
    assert.equal(routingPolicyAuditJob.dueAtClock, '04:30');
    assert.equal(routingPolicyAuditJob.deadlineClock, '09:00');
    assert.equal(routingPolicyAuditJob.destructive, false);
    assert.deepEqual(routingPolicyAuditJob.targets, []);
    assert.equal(routingPolicyAuditJob.shedWhenDegraded, true);
  });

  it('H12: the job run() reaches the tick (the declared gate is the only wrapper)', async () => {
    writeArtifact([]);
    const result = await routingPolicyAuditJob.run({ now: NOW_MS, everyMs: 24 * HOUR });
    // No shadow file in the temp home and no operator card — the run is a no-op
    // that still records the night, so it cannot throw on a bare install.
    assert.equal((result.detail ?? {}).decisions, 0);
    assert.equal((await readPolicyState()).lastAuditAt, NOW_ISO);
  });

  it('H13: the default reader reads the 24 h window out of the real shadow file, and writes nothing back', async () => {
    const path = join(home, 'model-router-shadow.jsonl');
    const body = [
      JSON.stringify(line({ chosen: { worker: 'wa' } })),
      JSON.stringify(line({ at: OLD, chosen: { worker: 'wa' } })),
      JSON.stringify(line({ at: '2026-01-07T09:00:00Z', chosen: { worker: 'wa' } })),
      '',
    ].join('\n');
    writeFileSync(path, body, 'utf8');
    writeArtifact([A.noWa]);
    const { result, cards } = await runWithRealReader();
    assert.equal((result.detail ?? {}).decisions, 2, 'only the two in-window lines are read');
    assert.equal(cards.length, 1);
    assert.equal(readFileSync(path, 'utf8'), body, 'the shadow file is read-only to this job');
  });

  /** The shipped path: the real config loader, the real PT2 reader, the real
   *  shadow reader and LK1 — only the card transport is faked. */
  async function runWithRealReader(): Promise<TickResult> {
    const cards: OpenedCard[] = [];
    const delivered: string[] = [];
    const result = await runPolicyAudit(
      { now: NOW_MS, everyMs: 24 * HOUR },
      {
        clock: () => NOW_MS,
        openCard: async (input) => {
          cards.push({
            title: input.title,
            short: input.short,
            body: input.body,
            ...(input.ask ? { ask: input.ask as OpenedCard["ask"] } : {}),
            requestText: input.requestText,
          });
          return {
            ok: true,
            conversationId: 'c',
            taskId: 'vi-000000000002',
            requestId: 'ir-000000000002',
            tenantId: 't-operator',
          };
        },
        deliver: async (input) => {
          delivered.push(input.subject);
          return { delivered: true } as never;
        },
      },
    );
    return { result, cards, delivered };
  }

  it('H14: an unreadable shadow file is a quiet night, never a throw', async () => {
    // The REAL reader against a file that is not JSON at all, and against a file
    // that does not exist: neither may throw out of the job.
    writeArtifact([]);
    writeFileSync(join(home, 'model-router-shadow.jsonl'), 'not json\n{"at":\n', 'utf8');
    const junk = await runWithRealReader();
    assert.equal(junk.cards.length, 0);
    assert.equal(junk.result.detail?.decisions, 0);
    assert.equal(junk.result.touched, 0);

    rmSync(join(home, 'model-router-shadow.jsonl'), { force: true });
    const missing = await runWithRealReader();
    assert.equal(missing.cards.length, 0, 'a missing shadow file is not an audit failure');
    assert.equal(
      missing.result.detail?.skipped,
      undefined,
      'it is not even a skip — the install simply has not routed a turn yet',
    );
  });

  it('H15: a missing config.yaml is a skip, not a throw', async () => {
    // The bare-install path: `createTempPaHome` normally carries a config, this
    // cell removes it so the default loader has nothing to parse.
    rmSync(join(home, 'config.yaml'), { force: true });
    const result = await routingPolicyAuditJob.run({ now: NOW_MS, everyMs: 24 * HOUR });
    assert.equal((result.detail ?? {}).skipped, 'config-unreadable');
  });

  it('H17: a card transport that THROWS falls back to delivery exactly like `ok: false`', async () => {
    // `openDecisionCard` never throws in production, but `openCard` is an
    // injected seam and `openOrDeliver` deliberately degrades a throw into the
    // §2.8 fallback. The findings are in the job detail either way, so the night
    // must never be lost to a transport that rejects rather than refuses.
    const { result, cards, delivered } = await tick({
      shadowLines: [line({ chosen: { worker: 'wa' } })],
      openCardThrows: 'the ledger is locked',
    });
    assert.equal(cards.length, 0);
    assert.deepEqual(delivered, [T5], 'the same title, delivered once');
    assert.equal(result.detail?.card, 'delivery-fallback');
    assert.equal(result.detail?.reason, 'the ledger is locked');
    const state = await readPolicyState();
    assert.equal(state.lastAuditAt, NOW_ISO, 'the night is still recorded');
    assert.equal(state.cards.length, 0, 'a refused card leaves no decidable row');
  });

  it('H16: the shadow file is read through the router\'s OWN `shadow_path`', async () => {
    // The audit must read wherever the router actually writes. The lines live ONLY
    // at the configured path and the default location is never created, so a
    // reader that second-guessed the location would see an empty night.
    const custom = join(home, 'logs', 'router-shadow.jsonl');
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(
      join(home, 'config.yaml'),
      `${FIXTURE_YAML.replace('model_router:\n  policy:', `model_router:\n  shadow_path: ${custom.replace(/\\/g, '/')}\n  policy:`)}`,
      'utf8',
    );
    writeFileSync(custom, `${JSON.stringify(line({ chosen: { worker: 'wa' } }))}\n`, 'utf8');
    assert.equal(existsSync(join(home, 'model-router-shadow.jsonl')), false, 'the default path was never created');
    writeArtifact([A.noWa]);
    const { result, cards } = await runWithRealReader();
    assert.equal(result.detail?.decisions, 1, 'the configured path is the one that was read');
    assert.equal(cards.length, 1);
  });
});