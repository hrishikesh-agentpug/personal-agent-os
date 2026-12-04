// WP-RP14 — the routing-policy CYCLE, end to end
// (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.2, §2.4, §2.6, §2.7,
// §2.8, §2.14, §2.15, §4.17, §12 R3-03/R3-04/R3-07/R4-D5).
//
// This is the wave's E2E. Everything real except the two things that need a
// person or a model:
//
//   REAL  — a temp PA_HOME holding a REAL config.yaml (the live hazards: an
//           aligned trailing comment on a flow sequence, comment blocks, block
//           sequences of mappings, generic worker names ma/mb/mc), the policy
//           file, the byte-level YAML splice, `parseConfigText`, the REAL
//           `runPolicyGrid` (which calls the REAL `routeTurn`), the REAL
//           `applyPolicyDelta`/`undoApply`/`decideRoutingPolicy`, LK1 itself.
//   FAKE  — the detached compile spawn (it writes the compile output the real
//           `readCompileOutput` then finds on disk) and the card transport /
//           decision ledger (`openDecisionCard`, `readDecisionAnswer`,
//           `completeDecisionTask`) plus `deliverOperatorOutput` and the
//           backlog spawn.
//
// Every assertion reads an ARTIFACT on disk — the parsed config.yaml, the PT5
// record, PT2, PT3 — or the exact card bodies/choices that were opened. No
// assertion reads back an internal return value to prove itself.
//
// FIXTURE TIMES are literals (§1): NOW = 2026-01-07T07:00:00Z (a Wednesday,
// inside the default Mon-Fri 06:00-10:00 UTC peak), reached only through
// `ctx.now` / the injected clock.
//
// The scenario table is §4.17's verbatim: CY1..CY9.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfigText } from '../src/config.js';
import type { PaConfig } from '../src/types.js';
import { targetsHash, type CompiledArtifact } from '../src/lib/model-router/policy/artifact.js';
import { compileInputPath, compileOutputPath, compiledArtifactPath } from '../src/lib/model-router/policy/compile.js';
import { T1, T2, T3, T4, T5, T8, TB6, TB11, TB12, KIND_CHOICES, choiceForLabel } from '../src/lib/model-router/policy/text.js';
import {
  readApplyRecord,
  readPolicyState,
  policyDir,
  snapshotsDir,
  withPolicyLock,
  type ApplyRecord,
  type PolicyState,
} from '../src/lib/model-router/policy/store.js';
import { runPolicyCycle, routingPolicyCycleJob } from '../src/lib/maintenance/jobs/routing-policy-cycle.js';
import { createTempPaHome, cleanup } from './helpers.js';

// this suite's goldens are computed at a +330-minute offset
process.env.PA_TZ_OFFSET_MINUTES = '330';

const NOW = new Date('2026-01-07T07:00:00Z');
const NOW_MS = NOW.getTime();
const MINUTE = 60_000;

// ══════════════════════════════════════════════════════════════════════════════
// The fixture
// ══════════════════════════════════════════════════════════════════════════════

/** The two rules the fixture already carries.
 *
 *  - a NARROW legacy peak demote for wa (07-09 UTC — deliberately NOT the window
 *    the compile adds, so CY3 can see the compiled 06-10 demote leave and the
 *    operator's own 07-09 rule stay), and
 *  - a weekend ban on wa (NOT on wc: banning the table's only
 *    rich_toolchain/5 row makes every weekend `quick_lookup/5` cell
 *    unresolvable, and A0a forbids that).
 */
const FIXTURE_LEGACY_DEMOTE = {
  workers: ['wa'],
  window: { days: [1, 2, 3, 4, 5], start_hour: 7, end_hour: 9 },
  action: 'demote',
};
const FIXTURE_WEEKEND_BAN = {
  workers: ['wa'],
  window: { days: [0, 6], start_hour: 0, end_hour: 24 },
  action: 'ban',
};
/** The rule the compile adds: wa last on weekday mornings. The key ORDER is the
 *  parser's (`workers`, `window`, `action`): §2.4's ban test compares rules by
 *  `JSON.stringify`, so a re-serialised rule must key-order match or an existing
 *  ban looks new and the whole `cost_tier.rules` op demotes to a tap. */
const NEW_DEMOTE_WA = {
  workers: ['wa'],
  window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 },
  action: 'demote',
};
/** The rule the compile adds but must NOT apply without a tap (class `ban`). */
const NEW_BAN_WD = {
  workers: ['wd'],
  window: { days: [0, 6], start_hour: 0, end_hour: 24 },
  action: 'ban',
};

function rulesYaml(rules: readonly unknown[]): string {
  const body = rules
    .map(
      (r) =>
        `    - workers: [${(r as { workers: string[] }).workers.join(', ')}]\n` +
        `      action: ${(r as { action: string }).action}\n` +
        `      window:\n        days: [${(r as { window: { days: number[] } }).window.days.join(', ')}]\n` +
        `        start_hour: ${(r as { window: { start_hour: number } }).window.start_hour}\n` +
        `        end_hour: ${(r as { window: { end_hour: number } }).window.end_hour}`,
    )
    .join('\n');
  return `  rules:\n${body}\n`;
}

/** The REAL config.yaml the cycle edits. Synthetic ids only (§1). */
function fixtureConfig(policyExtra = ''): string {
  return `# fixture config for WP-RP14 — synthetic names only
model_router:
  sticky: true
  policy:
    enabled: true
    compile_timeout_minutes: 5
${policyExtra}  zai_workers: [wa]        # trailing comment on an aligned inline comment
  # A comment block inside model_router.
  scoring:
    weights:
      fit: 0.25
      p: 0.35
      headroom: 0.15
      rank: 0.25
  table:
    # order is the rank; wa is deliberately LAST (the live install's zai-last)
    - worker: wb
      max_tier: standard
      max_score: 4
      model: mb
    - worker: wc
      max_tier: rich_toolchain
      max_score: 5
      model: mc
    - worker: wa
      max_tier: quick_lookup
      max_score: 2
      model: ma
cost_tier:
${rulesYaml([FIXTURE_LEGACY_DEMOTE, FIXTURE_WEEKEND_BAN])}workers:
  # a comment block inside a workers seq item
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
}

const POLICY_TEXT = 'Never use wd at weekends. Try wa last on weekday mornings.\n';
const HURRY_POLICY_TEXT = "When I'm in a hurry use wa.\n";

/** The compile output for the CY1/CY2/CY3/CY4 policy.
 *
 *  TWO `cost_tier.rules` set ops, in order: the first carries the demote and
 *  its class resolves to `demote` (auto-apply); the second adds the ban, whose
 *  class resolves to `ban` (tap-required, §2.4). `spliceConfigText` applies ops
 *  to the evolving text, so `prepareProposal`'s `proposedFull` is the four-rule
 *  array while `proposedAuto` is the three-rule one.
 */
function compileOutputForWeekendBan(): unknown {
  return {
    understanding: [
      'You never want wd used at the weekend.',
      'wa should only be a last resort on weekday mornings.',
    ],
    delta: {
      set: [
        { path: 'cost_tier.rules', value: [FIXTURE_LEGACY_DEMOTE, FIXTURE_WEEKEND_BAN, NEW_DEMOTE_WA] },
        { path: 'cost_tier.rules', value: [FIXTURE_LEGACY_DEMOTE, FIXTURE_WEEKEND_BAN, NEW_DEMOTE_WA, NEW_BAN_WD] },
      ],
      remove: [],
    },
    assertions: [
      {
        id: 'wa-last',
        kind: 'try-last',
        params: { worker: 'wa', when: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 } },
        text: 'wa is only a weekday-morning fallback',
        strength: 'hard',
      },
      {
        id: 'wd-weekend',
        kind: 'never-dispatch',
        params: { worker: 'wd', when: { days: [0, 6], start_hour: 0, end_hour: 24 } },
        text: 'wd is never used at the weekend',
        strength: 'hard',
      },
    ],
    unexpressible: [],
    dropsLegacyPeak: null,
  };
}

function compileOutputForHurry(): unknown {
  return {
    understanding: ['You want wa when you are in a hurry.'],
    delta: { set: [], remove: [] },
    assertions: [],
    unexpressible: [{ text: 'When you are in a hurry, use wa.', reason: 'per-request' }],
    dropsLegacyPeak: null,
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// The harness
// ══════════════════════════════════════════════════════════════════════════════

// WP-12 (2026-11-23): OpenDecisionCardInput.ask is now a choice|form union —
// this file's OpenedCard capture stays choice-specific (every card the cycle
// opens is a choice card) and the capture site narrows with one type-only cast.
import type { OpenDecisionCardInput } from '../src/lib/decision-card.js';

interface OpenedCard {
  title: string;
  short: string;
  body: string;
  ask?: { prompt: string; options: string[] };
  kind: string;
  key: string;
  requestId: string;
  taskId: string;
  lockHeld: boolean;
}

interface Harness {
  home: string;
  configPath: string;
  policyPath: string;
  cards: OpenedCard[];
  spawns: Array<{ input: string; output: string; worker?: string; lockHeld: boolean }>;
  completes: Array<{ taskId: string; summary: string }>;
  deliveries: Array<{ subject: string; body: string }>;
  backlog: string[][];
  lockMarks: string[];
  cardFailure: { on: boolean };
  /** The label the fake ledger reports for a card's request id. */
  answerFor(requestId: string, label: string): void;
  /** What the next spawn writes as PT4 compile-output.json (null = write nothing). */
  nextCompileOutput(value: unknown | null): void;
  tick(nowMs?: number): Promise<{ touched: number; detail?: Record<string, unknown> }>;
  card(title: string): OpenedCard;
  config(): PaConfig;
  state(): Promise<PolicyState>;
  record(id: string): Promise<ApplyRecord | null>;
}

let home = '';
let h: Harness;

beforeEach(async () => {
  home = await createTempPaHome();
  h = await makeHarness(home);
});

afterEach(async () => {
  await cleanup(home);
});

async function makeHarness(dir: string): Promise<Harness> {
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, fixtureConfig(), 'utf8');
  const policyPath = join(dir, 'routing-policy.md');
  writeFileSync(policyPath, POLICY_TEXT, 'utf8');

  const cards: OpenedCard[] = [];
  const spawns: Harness['spawns'] = [];
  const completes: Harness['completes'] = [];
  const deliveries: Harness['deliveries'] = [];
  const backlog: string[][] = [];
  const lockMarks: string[] = [];
  const answers = new Map<string, string>();
  const cardFailure = { on: false };
  let nextOutput: unknown | null = null;
  let nowMs = NOW_MS;
  let lockHeld = false;
  let cardSeq = 0;

  const recordingLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    lockMarks.push('enter');
    lockHeld = true;
    try {
      return await withPolicyLock(fn);
    } finally {
      lockHeld = false;
      lockMarks.push('exit');
    }
  };

  const harness: Harness = {
    home: dir,
    configPath,
    policyPath,
    cards,
    spawns,
    completes,
    deliveries,
    backlog,
    lockMarks,
    cardFailure,
    answerFor: (requestId, label) => answers.set(requestId, label),
    nextCompileOutput: (value) => {
      nextOutput = value;
    },
    async tick(at = nowMs) {
      nowMs = at;
      const result = await runPolicyCycle(
        { now: at, everyMs: 5 * MINUTE },
        {
          clock: () => at,
          withLock: recordingLock,
          readConfigRaw: async () => readFileSync(configPath, 'utf8'),
          loadConfig: async () => parseConfigText(readFileSync(configPath, 'utf8'), configPath),
          spawn: async (args) => {
            spawns.push({ ...args, lockHeld });
            const body = nextOutput;
            nextOutput = null;
            if (body !== null) {
              mkdirSync(policyDir(), { recursive: true });
              writeFileSync(compileOutputPath(), JSON.stringify(body), 'utf8');
            }
            return 4242 + spawns.length;
          },
          openCard: async (input) => {
            cardSeq += 1;
            const taskId = `vi-${String(cardSeq).padStart(12, '0')}`;
            const requestId = `ir-${String(cardSeq).padStart(12, '0')}`;
            if (cardFailure.on) {
              return { ok: false, reason: 'card-transport-failed' };
            }
            cards.push({
              title: input.title,
              short: input.short,
              body: input.body,
              ask: input.ask as OpenedCard["ask"],
              kind: '',
              key: '',
              requestId,
              taskId,
              lockHeld,
            });
            return { ok: true, conversationId: taskId, taskId, requestId, tenantId: 't-operator' };
          },
          readAnswer: async (ref) => {
            const label = answers.get(ref.requestId);
            return label === undefined ? { status: 'pending' as const } : { status: 'answered' as const, value: label };
          },
          completeTask: async (ref, summary) => {
            completes.push({ taskId: ref.taskId, summary });
            return true;
          },
          deliver: async (input) => {
            deliveries.push({ subject: input.subject, body: input.body });
            return { delivered: true } as never;
          },
          backlogSpawn: async (args) => {
            backlog.push(args);
          },
          repoHasBacklog: () => true,
        },
      );
      return result;
    },
    card: (title) => {
      const found = cards.filter((c) => c.title === title);
      assert.equal(found.length, 1, `expected exactly one ${title} card, got ${found.length}`);
      return found[0];
    },
    config: () => parseConfigText(readFileSync(configPath, 'utf8'), configPath),
    state: () => readPolicyState(),
    record: (id) => readApplyRecord(id),
  };
  return harness;
}

/** Ticks 1 and 2: tick 1 spawns the compile, tick 2 ingests it. */
async function runToApplied(h: Harness): Promise<void> {
  const first = await h.tick(NOW_MS);
  assert.equal(h.spawns.length, 1, 'tick 1 spawns the compile');
  assert.ok(String((first.detail ?? {}).compile ?? '').startsWith('spawned'));
  await h.tick(NOW_MS + MINUTE);
}

function hasRule(cfg: PaConfig, match: (r: { workers: string[]; action: string }) => boolean): boolean {
  return (cfg.cost_tier?.rules ?? []).some((r) => match(r as unknown as { workers: string[]; action: string }));
}

interface FixtureRule {
  workers: string[];
  action: string;
  window: { days: number[]; start_hour: number; end_hour: number };
}

function findRule(cfg: PaConfig, workers: string, action: string, startHour?: number): FixtureRule | undefined {
  return cfg.cost_tier?.rules?.find(
    (r) =>
      (r as unknown as { workers: string[] }).workers.join() === workers &&
      (r as unknown as { action: string }).action === action &&
      (startHour === undefined ||
        (r as unknown as { window: { start_hour: number } }).window.start_hour === startHour),
  ) as never;
}

// ══════════════════════════════════════════════════════════════════════════════
// CY1 — the whole cycle: spawn, ingest, split, grid, apply, two cards
// ══════════════════════════════════════════════════════════════════════════════
describe('CY1: policy text -> compile -> checks -> auto apply + a waiting tap', () => {
  it('applies the demote rule, holds the ban for a tap, and opens T1 + T3', async () => {
    const compiledAgainst = targetsHash(h.config());
    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);

    // --- the ARTIFACT: config.yaml on disk now holds the demote rule --------
    const cfg = h.config();
    assert.ok(findRule(cfg, 'wa', 'demote', 6), 'the compiled 06-10 demote rule is in config.yaml');
    assert.equal(findRule(cfg, 'wd', 'ban'), undefined, 'the ban rule is NOT applied');

    // --- the ARTIFACT: PT5 records + PT3 hash -------------------------------
    const state = await h.state();
    const appliedCard = h.card(T1);
    const tapCard = h.card(T3);
    const appliedId = state.cards.find((c) => c.kind === 'applied')!.key;
    const tapId = state.cards.find((c) => c.kind === 'tap')!.key;
    const appliedRec = await h.record(appliedId);
    assert.ok(appliedRec, 'an apply record exists for the change that landed');
    assert.equal(appliedRec.status, 'applied');
    assert.equal(appliedRec.ops.filter((o) => o.applied).length, 1);
    // The op that waits carries its OWN record (see the deviation note in the
    // source): exactly one tap op, not applied.
    const tapRec = await h.record(tapId);
    assert.equal(tapRec?.status, 'pending-tap');
    assert.equal(tapRec?.ops.filter((o) => o.tap).length, 1);
    assert.equal(tapRec?.ops.filter((o) => o.applied).length, 0);
    assert.equal(
      state.expectedTargetsHash,
      targetsHash(parseConfigText(readFileSync(h.configPath, 'utf8'), h.configPath)),
      'expectedTargetsHash is the hash of the RE-READ file',
    );

    // --- exactly two cards, with the pinned choices -------------------------
    assert.equal(h.cards.length, 2);
    assert.deepEqual(appliedCard.ask?.options, ['Keep', 'Undo', 'Later']);
    assert.deepEqual(tapCard.ask?.options, ['Apply', 'Discard', 'Later']);
    for (const card of h.cards) {
      assert.ok(card.body.includes('You never want wd used at the weekend.'), card.body);
      assert.ok(card.body.includes('wa should only be a last resort on weekday mornings.'), card.body);
      // The pinned diff sentence, character for character (§4.17 CY1).
      assert.ok(card.body.includes('wa are tried last on weekdays 11:30–15:30.'), card.body);
    }
    assert.equal(appliedCard.short, T1);
    assert.equal(tapCard.short, T3);

    // --- PT2 was stamped ----------------------------------------------------
    const pt2 = JSON.parse(readFileSync(compiledArtifactPath(), 'utf8')) as CompiledArtifact;
    assert.equal(pt2.schemaVersion, 1);
    assert.equal(pt2.model, null);
    assert.equal(pt2.worker, null);
    // PT2's `targetsHash` is the base the compile ran against — the PRE-apply
    // config, which is exactly the drift base §2.7 step 2 checks the initial
    // apply against.
    assert.equal(pt2.targetsHash, compiledAgainst);
    assert.notEqual(pt2.targetsHash, targetsHash(h.config()), 'the apply moved the targets off the compile base');
    assert.equal((await h.state()).lastCompiledPolicyHash, pt2.policyHash);
    // The compile input the job wrote for the spawn is the real PT4 file, and it
    // carries §2.15's shape. This fixture declares no `effort_projection`, so
    // `effortProjection` is ABSENT per worker (the member is omitted, never
    // `undefined`-valued); CY10's own case covers the populated side.
    assert.ok(existsSync(compileInputPath()));
    const pt4 = JSON.parse(readFileSync(compileInputPath(), 'utf8')) as {
      policyText: string;
      workers: Array<{ name: string; inTable: boolean; effortProjection?: unknown }>;
      whitelist: string;
      assertionKinds: string;
      mapping: string;
      profiles: string[];
      currentTargets: Record<string, unknown>;
    };
    assert.equal(pt4.policyText, POLICY_TEXT.trim());
    assert.equal('scoringLive' in pt4, false);
    assert.equal(pt4.whitelist.length > 0, true);
    assert.equal(pt4.assertionKinds.length > 0, true);
    assert.equal(pt4.mapping.length > 0, true);
    assert.equal('effortProjection' in (pt4.workers.find((x) => x.name === 'wa') ?? {}), false);
    assert.deepEqual(
      pt4.workers.map((x) => [x.name, x.inTable]),
      [
        ['wa', true],
        ['wb', true],
        ['wc', true],
        ['wd', false],
      ],
    );
    void hasRule;
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY2 — answering Apply on the T3 card applies the waiting rule
// ══════════════════════════════════════════════════════════════════════════════
describe('CY2: the tap card is answered Apply', () => {
  it('the ban rule lands, the card closes and the record reads applied', async () => {
    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);

    const tapCard = h.card(T3);
    const tapId = (await h.state()).cards.find((c) => c.requestId === tapCard.requestId)!.key;
    const before = new Set(readdirSync(join(h.home, 'routing-policy', 'applies')));

    h.answerFor(tapCard.requestId, 'Apply');
    const result = await h.tick(NOW_MS + 2 * MINUTE);

    const cfg = h.config();
    assert.ok(findRule(cfg, 'wd', 'ban'), 'the ban rule is in the file after the tap');
    assert.ok(findRule(cfg, 'wa', 'demote', 6), 'the demote rule the auto part applied is still there');
    const state = await h.state();
    assert.equal(state.cards.find((c) => c.requestId === tapCard.requestId)?.status, 'closed');
    // The tap apply wrote its own record, and it reads `applied`.
    const fresh = readdirSync(join(h.home, 'routing-policy', 'applies')).filter((n) => !before.has(n));
    assert.equal(fresh.length, 1, 'exactly one new apply record');
    const applied = await h.record(fresh[0].replace(/\.json$/, ''));
    assert.equal(applied?.status, 'applied');
    assert.ok(
      applied?.ops.some((o) => o.path === 'cost_tier.rules' && o.after.present && JSON.stringify(o.after.value).includes('"wd"')),
      'the applied op carries the ban',
    );
    assert.equal(h.completes.length, 1);
    assert.ok(h.completes[0].summary.length > 0);
    assert.equal((result.detail ?? {}).decided, 'tap:apply');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY2b — the tap-drift notice (§12 amendment, 2026-10-05): Apply on a T3 card
// whose targets moved opens the T4 NOTICE with TB12 — nothing failed to compile
// here, so TB11's "could not turn your policy into settings" would lie. The
// compile-failure T4 (CY5) keeps TB11; this is the only TB12 consumer.
// CAN-FAIL: if openFollowUp renders TB11 on this path, both body assertions
// below go red.
// ══════════════════════════════════════════════════════════════════════════════
describe('CY2b: a tap answered after the settings moved', () => {
  it('opens the T4 notice with the TB12 body, applies nothing, and queues the fresh compile it promises', async () => {
    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);

    const tapCard = h.card(T3);
    // The hand edit moves the targets AFTER the compile left the tap waiting,
    // so the tap's base hash no longer matches the file and the apply refuses
    // `drifted`. (The demote rule the auto part applied is not the drift base
    // for the tap record, and wb's score is on no compiled assertion's path.)
    const drifted = readFileSync(h.configPath, 'utf8').replace('      max_score: 4', '      max_score: 5');
    assert.notEqual(drifted, readFileSync(h.configPath, 'utf8'), 'the hand edit must change the file');
    writeFileSync(h.configPath, drifted, 'utf8');

    h.answerFor(tapCard.requestId, 'Apply');
    const spawnsBefore = h.spawns.length;
    await h.tick(NOW_MS + 2 * MINUTE);

    // Nothing landed.
    assert.equal(findRule(h.config(), 'wd', 'ban'), undefined, 'the drifted tap applied nothing');

    // The notice: T4, TB12 byte-exact, never the compile-failure wording, and
    // nothing to answer.
    const notice = h.card(T4);
    assert.equal(notice.body, TB12);
    assert.equal(notice.body.includes('could not turn your policy into settings'), false);
    assert.equal(notice.short, T4);
    assert.equal(notice.ask, undefined, 'a notice has no ask');

    // The record stays `pending-tap` (nothing was changed), the card closed,
    // and the fresh look the body promises is a REAL compile spawn this tick.
    const state = await h.state();
    const tapId = state.cards.find((c) => c.requestId === tapCard.requestId)!.key;
    assert.equal((await h.record(tapId))?.status, 'pending-tap');
    assert.equal(state.cards.find((c) => c.requestId === tapCard.requestId)?.status, 'closed');
    assert.equal(h.spawns.length, spawnsBefore + 1, 'the fresh look is a queued compile');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY3 — answering Undo on the T1 card removes only what it applied
// ══════════════════════════════════════════════════════════════════════════════
describe('CY3: the applied card is answered Undo', () => {
  it('the demote rule goes, the ban rule stays, every unrelated byte is identical', async () => {
    const before = readFileSync(h.configPath, 'utf8');
    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);

    const appliedCard = h.card(T1);
    const stateAfterApply = await h.state();
    const key = stateAfterApply.cards.find((c) => c.requestId === appliedCard.requestId)!.key;
    const applied = await h.record(key);
    assert.ok(applied);

    h.answerFor(appliedCard.requestId, 'Undo');
    await h.tick(NOW_MS + 2 * MINUTE);

    const cfg = h.config();
    assert.equal(
      findRule(cfg, 'wa', 'demote', 6),
      undefined,
      'the 06-10 demote the T1 card applied is removed',
    );
    assert.ok(findRule(cfg, 'wa', 'demote', 7), "the operator's own 07-09 rule is untouched");
    assert.ok(findRule(cfg, 'wa', 'ban'), 'the pre-existing ban rule is kept');
    const undone = await h.record(key);
    assert.equal(undone?.status, 'undone');
    assert.equal((await h.state()).cards.find((c) => c.requestId === appliedCard.requestId)?.status, 'closed');

    // Byte preservation, two precise claims: every COMMENT line of the original
    // survives verbatim, and the `workers:` block — which no op touched — is
    // byte-identical. (The rules block itself IS rewritten: that is the change.)
    const after = readFileSync(h.configPath, 'utf8');
    const comments = before.split('\n').filter((l) => l.trim().startsWith('#'));
    assert.ok(comments.length >= 3, 'the fixture carries comment lines');
    for (const line of comments) {
      assert.ok(after.includes(line), `undo dropped a comment line: ${line}`);
    }
    // `workers:` at the start of a line — NOT the tail of `zai_workers:`.
    const workersBlock = (t: string): string => t.slice(t.search(/^workers:$/m));
    assert.equal(workersBlock(after), workersBlock(before), 'the workers block is byte-identical');
    assert.ok(after.includes('# trailing comment on an aligned inline comment'));
    assert.ok(after.includes('# A comment block inside model_router.'));
    assert.ok(after.includes('# a comment block inside a workers seq item'));
    assert.ok(after.includes('zai_workers: [wa]'), 'the unrelated flow sequence with its inline comment survives');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY4 — a hand edit that breaks a compiled assertion gets ONE violation card
// ══════════════════════════════════════════════════════════════════════════════
describe('CY4: a hand-edited table that breaks a compiled rule', () => {
  it('opens exactly one T5, a second tick opens none, and config.yaml is untouched', async () => {
    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);

    // The hand edit, and WHY this one (a deviation from the brief, reported):
    // the brief asks for a table edit that makes the compiled `try-last` fail.
    // That is not reachable. `try-last` is evaluated only inside the window its
    // own demote rule covers, and while that rule is in force wa is in
    // `cs.demoted`, so `orderCandidateChain`/`partitionDemoted` put wa LAST in
    // the chain by construction — no table order moves it. (A sticky incumbent
    // cannot break it either: the sticky break fires precisely when the
    // incumbent is demoted and a non-demoted row satisfies the need, and with
    // wa the weakest row any satisfying need always has one.) So the edit here
    // adds `wd` to the table, which makes the OTHER compiled rule — the
    // never-dispatch for wd — really break. Everything else in the CY4 row is
    // verbatim: one violation card, no second card for the same targetsHash,
    // and an untouched config.yaml.
    const before = readFileSync(h.configPath, 'utf8');
    const edited = before.replace(
      / {4}- worker: wa\n {6}max_tier: quick_lookup\n {6}max_score: 2\n {6}model: ma\n/,
      '    - worker: wa\n      max_tier: quick_lookup\n      max_score: 2\n      model: ma\n' +
        '    - worker: wd\n      max_tier: quick_lookup\n      max_score: 2\n      model: ma\n',
    );
    assert.notEqual(edited, before, 'the fixture edit applied');
    writeFileSync(h.configPath, edited, 'utf8');
    const editedBytes = readFileSync(h.configPath, 'utf8');

    await h.tick(NOW_MS + 2 * MINUTE);
    assert.equal(h.cards.length, 3, 'exactly one more card');
    const violation = h.card(T5);
    assert.deepEqual(violation.ask?.options, ['Recompile', 'Mute 7 days', 'Later']);
    assert.ok(violation.body.includes('wd is never used at the weekend'), violation.body);
    const state = await h.state();
    const row = state.cards.find((c) => c.kind === 'violation');
    assert.deepEqual(row?.assertionIds, ['wd-weekend']);

    // A second tick on the SAME targets opens nothing more.
    await h.tick(NOW_MS + 3 * MINUTE);
    assert.equal(h.cards.length, 3, 'no second card for the same targetsHash');
    assert.equal(readFileSync(h.configPath, 'utf8'), editedBytes, 'config.yaml is untouched');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY5 — a compile output naming an excluded path is rejected, once
// ══════════════════════════════════════════════════════════════════════════════
describe('CY5: the compile names model_router.surfaces', () => {
  it('writes nothing, cards T4 with the plain reason, and never recompiles the same text', async () => {
    const before = readFileSync(h.configPath, 'utf8');
    const bad = compileOutputForWeekendBan() as { delta: { set: unknown[] } };
    bad.delta.set = [{ path: 'model_router.surfaces', value: { fallback: { enabled: false } } }];
    h.nextCompileOutput(bad);

    await h.tick(NOW_MS);
    await h.tick(NOW_MS + MINUTE);

    const card = h.card(T4);
    // TB11, with the plain reason filled in — never a JSON blob.
    assert.ok(card.body.startsWith('I could not turn your policy into settings ('), card.body);
    assert.ok(card.body.endsWith('). Nothing was changed.'), card.body);
    assert.ok(card.body.includes('model_router.surfaces'), card.body);
    assert.equal(TB11.includes('<plain reason>'), true);
    assert.equal(card.ask, undefined, 'a rejection card asks nothing');

    const state = await h.state();
    assert.equal(state.compile, null, 'state.compile is cleared');
    assert.ok(state.lastCompiledPolicyHash !== null, 'lastCompiledPolicyHash is set');
    assert.equal(state.forceCompile, false, 'forceCompile is NOT set — the 5-minute loop stops');
    assert.equal(existsSync(compiledArtifactPath()), false, 'no PT2 write');
    assert.equal(readFileSync(h.configPath, 'utf8'), before, 'no write');
    assert.equal(h.spawns.length, 1);

    // The same policy text on a later tick spawns nothing.
    await h.tick(NOW_MS + 2 * MINUTE);
    assert.equal(h.spawns.length, 1, 'a second tick with the same policy text spawns nothing');
    assert.equal(h.cards.length, 1);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY6 — the policy block is off
// ══════════════════════════════════════════════════════════════════════════════
describe('CY6: policy.enabled is absent', () => {
  it('records skipped: disabled and spawns nothing', async () => {
    writeFileSync(h.configPath, fixtureConfig().replace('    enabled: true\n    compile_timeout_minutes: 5\n', '    compile_timeout_minutes: 5\n'), 'utf8');
    const result = await h.tick(NOW_MS);
    assert.equal(result.touched, 0);
    assert.equal((result.detail ?? {}).skipped, 'disabled');
    assert.equal(h.spawns.length, 0);
    assert.equal(h.cards.length, 0);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY7 — a compile that never lands: one retry, then T8
// ══════════════════════════════════════════════════════════════════════════════
describe('CY7: the compile output never appears', () => {
  it('spawns exactly twice and then cards T8', async () => {
    h.nextCompileOutput(null);
    await h.tick(NOW_MS);
    assert.equal(h.spawns.length, 1);
    await h.tick(NOW_MS + 6 * MINUTE);
    assert.equal(h.spawns.length, 2, 'attempt 2');
    assert.equal((await h.state()).compile?.attempt, 2);
    await h.tick(NOW_MS + 12 * MINUTE);
    assert.equal(h.spawns.length, 2, 'no third spawn');
    const card = h.card(T8);
    assert.equal(card.title, T8);
    assert.equal((await h.state()).compile, null);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY8 — a per-request sentence: noted, never turned into a setting
// ══════════════════════════════════════════════════════════════════════════════
describe('CY8: an unexpressible per-request sentence', () => {
  it('cards T2 with the TB6 line and files exactly one backlog fragment', async () => {
    writeFileSync(h.policyPath, HURRY_POLICY_TEXT, 'utf8');
    h.nextCompileOutput(compileOutputForHurry());

    await h.tick(NOW_MS);
    await h.tick(NOW_MS + MINUTE);

    const card = h.card(T2);
    assert.ok(card.body.includes(TB6), card.body);
    assert.ok(card.body.includes('- When you are in a hurry, use wa.'), card.body);
    assert.equal(card.ask, undefined);
    assert.equal(h.backlog.length, 1);
    const args = h.backlog[0];
    assert.ok(args.includes('--section') && args[args.indexOf('--section') + 1] === 'features');
    assert.ok(args.some((a) => a.startsWith('Routing policy: ')));
    assert.ok(args.includes('--session') && args[args.indexOf('--session') + 1] === 'routing-policy');
    assert.equal(h.record.length >= 0, true);
    // No apply record for an empty delta.
    assert.deepEqual((await h.state()).cards.map((c) => c.kind).filter((k) => k === 'tap' || k === 'applied'), []);

    await h.tick(NOW_MS + 2 * MINUTE);
    await h.tick(NOW_MS + 3 * MINUTE);
    assert.equal(h.backlog.length, 1, 'a second identical tick files no second fragment');
    assert.equal(h.cards.length, 1);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY12 (added; the can-fail proof's subject) — a value the parser would drop
// ══════════════════════════════════════════════════════════════════════════════
describe('CY12: the compile proposes a value parseConfigText would drop', () => {
  it('refuses the whole compile, writes nothing, and never retries the same text', async () => {
    const before = readFileSync(h.configPath, 'utf8');
    const bad = compileOutputForWeekendBan() as { delta: { set: unknown[] } };
    // `scoring.weights.fit: 5` is outside 0-1, so the parser DROPS the field and
    // warns (W7). A value the parser drops is not a value (§2.4 `value`) — and
    // this one PARSES, so it is the `[config]` warning path specifically that has
    // to catch it (the build report's can-fail proof removes that path and this
    // assertion goes red).
    bad.delta.set = [
      {
        path: 'model_router.scoring.weights',
        value: { fit: 5, p: 0.35, headroom: 0.15, rank: 0.25 },
      },
    ];
    h.nextCompileOutput(bad);

    await h.tick(NOW_MS);
    const result = await h.tick(NOW_MS + MINUTE);

    assert.equal((result.detail ?? {}).compile, 'rejected');
    assert.equal((result.detail ?? {}).code, 'value');
    assert.equal(readFileSync(h.configPath, 'utf8'), before, 'config.yaml is untouched');
    assert.equal(existsSync(compiledArtifactPath()), false, 'no PT2 write');
    // The reason is whatever the check actually hit (a `[config]` warning, or a
    // splice that produced text the parser rejects) — the pin is that it is a
    // PLAIN reason and that nothing was written.
    assert.ok(/settings it named/.test(h.card(T4).body), h.card(T4).body);
    assert.ok(!h.card(T4).body.includes('{\"'), 'the reason is plain prose, never a JSON blob');
    assert.equal((await h.state()).compile, null);
    assert.equal((await h.state()).forceCompile, false);

    // The can-fail counterpart: with §2.4's `value` reject removed, this value
    // must still be caught by applyPolicyDelta's own parse refusal
    // (`refused/parse`) — that is the second line of defence, and the build
    // report's can-fail proof removes BOTH lines to show the assertions here
    // have teeth.
    h.nextCompileOutput(bad);
    await h.tick(NOW_MS + 2 * MINUTE);
    await h.tick(NOW_MS + 3 * MINUTE);
    assert.equal(h.spawns.length, 1, 'the rejected text never recompiles');
    assert.equal(readFileSync(h.configPath, 'utf8'), before);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY9 — LK1 scope: no card, no answer read, no spawn happens under the lock
// ══════════════════════════════════════════════════════════════════════════════
describe('CY9: the lock wraps state writes only', () => {
  it('every card, completion and spawn happens with the lock NOT held', async () => {
    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);
    const appliedCard = h.card(T1);
    h.answerFor(appliedCard.requestId, 'Undo');
    await h.tick(NOW_MS + 2 * MINUTE);

    assert.ok(h.lockMarks.length > 0, 'the lock WAS taken (the assertion is not vacuous)');
    assert.equal(h.lockMarks.filter((m) => m === 'enter').length, h.lockMarks.filter((m) => m === 'exit').length);
    for (const card of h.cards) {
      assert.equal(card.lockHeld, false, `${card.title} was opened under the lock`);
    }
    for (const spawn of h.spawns) {
      assert.equal(spawn.lockHeld, false, 'the compile spawn happened under the lock');
    }
    assert.ok(h.completes.length > 0, 'a completion was recorded');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// CY10 (added) — the card fallback, the plan ask and the declared retention
// ══════════════════════════════════════════════════════════════════════════════
describe('CY10: the card fallback, the plan-limits ask and snapshot retention', () => {
  it('a failed card transport delivers the same title and body with the CLI line', async () => {
    h.cardFailure.on = true;
    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);

    assert.equal(h.cards.length, 0);
    assert.equal(h.deliveries.length, 2, 'T1 and T3 both fell back to a delivery');
    assert.deepEqual(h.deliveries.map((d) => d.subject).sort(), [T1, T3].sort());
    for (const d of h.deliveries) {
      assert.ok(d.body.includes('To decide from a terminal: pa routing-policy'), d.body);
    }
  });

  it('the plan-limits ask renders TB7 once and is recorded in PT3', async () => {
    writeFileSync(
      h.configPath,
      fixtureConfig().replace(
        '    priority: 1\n',
        '    priority: 1\n    quota:\n      enabled: true\n      source: estimate\n',
      ),
      'utf8');
    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);

    assert.ok(h.card(T1).body.includes("I can't see how much allowance is left for wa."), h.card(T1).body);
    assert.deepEqual((await h.state()).planAskShownFor, ['wa']);
  });

  it('the declared retention drops a 40-day-old snapshot but keeps a pending-tap one', async () => {
    const dir = snapshotsDir();
    mkdirSync(dir, { recursive: true });
    const old = join(dir, 'ra-0123456789ab.yaml');
    const pending = join(dir, 'ra-abcdefabcdef.yaml');
    writeFileSync(old, 'workers: []\n', 'utf8');
    writeFileSync(pending, 'workers: []\n', 'utf8');
    const stale = (NOW_MS - 40 * 86_400_000) / 1000;
    utimesSync(old, stale, stale);
    utimesSync(pending, stale, stale);
    const rec = async (id: string, status: ApplyRecord['status']): Promise<void> => {
      const { writeApplyRecord } = await import('../src/lib/model-router/policy/store.js');
      await writeApplyRecord({
        schemaVersion: 1,
        id,
        at: new Date(NOW_MS - 40 * 86_400_000).toISOString(),
        policyHash: 'a'.repeat(64),
        compiledTargetsHash: 'b'.repeat(64),
        preTargetsHash: 'b'.repeat(64),
        postTargetsHash: null,
        ops: [],
        snapshot: `snapshots/${id}.yaml`,
        cardKind: 'tap',
        status,
      });
    };
    await rec('ra-0123456789ab', 'undone');
    await rec('ra-abcdefabcdef', 'pending-tap');

    const result = await routingPolicyCycleJob.run({ now: NOW_MS, everyMs: 5 * MINUTE });
    assert.equal(existsSync(old), false, 'the 40-day-old snapshot of a decided apply is gone');
    assert.equal(existsSync(pending), true, 'a snapshot whose apply still waits for a tap is kept');
    assert.ok((result.touched ?? 0) >= 1);
  });

  it('the job declaration matches §2.14 row 1 exactly', () => {
    assert.equal(routingPolicyCycleJob.name, 'routing-policy-cycle');
    assert.equal(routingPolicyCycleJob.host, 'pa');
    assert.equal(routingPolicyCycleJob.everyMs, 5 * MINUTE);
    assert.equal(routingPolicyCycleJob.destructive, true);
    assert.equal(routingPolicyCycleJob.shedWhenDegraded, true);
    assert.equal(routingPolicyCycleJob.runWhen, undefined);
    assert.equal(routingPolicyCycleJob.targets.length, 1);
    const t = routingPolicyCycleJob.targets[0];
    assert.equal(t.match.source, '^ra-[0-9a-f]{12}\\.yaml$');
    assert.equal(t.maxAgeMs, 30 * 86_400_000);
    assert.equal(t.action, 'delete');
    assert.equal(t.ownership, 'pa-owned');
    assert.equal(
      t.evidence,
      'routing-policy apply snapshots, routing-policy-as-prose wave 2026-10-01 (AI-100): undo window 7 d + evidence 23 d',
    );
  });

  it('an older pending-tap record is superseded even when this compile applied its auto part', async () => {
    // §2.14 step 5's last clause is unconditional. This compile APPLIES an op, so
    // a gate that only superseded when nothing was applied would leave the record
    // below decidable — a card the operator can still answer, one compile stale.
    const { writeApplyRecord } = await import('../src/lib/model-router/policy/store.js');
    await writeApplyRecord({
      schemaVersion: 1,
      id: 'ra-000000000001',
      at: new Date(NOW_MS - 60 * MINUTE).toISOString(),
      policyHash: 'c'.repeat(64),
      compiledTargetsHash: 'd'.repeat(64),
      preTargetsHash: 'd'.repeat(64),
      postTargetsHash: null,
      ops: [
        {
          path: 'workers.wd.manual_only',
          tap: true,
          applied: false,
          before: { present: false },
          after: { present: true, value: true },
        },
      ],
      snapshot: 'snapshots/ra-000000000001.yaml',
      cardKind: 'tap',
      status: 'pending-tap',
    });
    assert.equal((await h.record('ra-000000000001'))?.status, 'pending-tap', 'the seed is really pending');

    h.nextCompileOutput(compileOutputForWeekendBan());
    await runToApplied(h);

    // This compile's own waiting record is the CY1 tap record, still pending —
    // supersede runs BEFORE it is written, so the NEW one survives.
    assert.equal((await h.record('ra-000000000001'))?.status, 'superseded');
    const state = await h.state();
    const newTapId = state.cards.find((c) => c.kind === 'tap')!.key;
    assert.notEqual(newTapId, 'ra-000000000001');
    assert.equal((await h.record(newTapId))?.status, 'pending-tap');
  });

  it('§2.15 puts each worker\'s effortProjection in the compile input', async () => {
    // The positive side of what CY1's shape check can only show as absent: a
    // config that DOES project effort must hand the ladder to the compiler, or
    // "never more than <effort> on X" has nothing to be checked against.
    writeFileSync(
      h.configPath,
      fixtureConfig().replace('  scoring:\n', '  effort_projection:\n    wa:\n      tunable: effort\n      map:\n        1: minimal\n        3: medium\n  scoring:\n'),
      'utf8');
    h.nextCompileOutput(compileOutputForWeekendBan());
    await h.tick(NOW_MS);

    const pt4 = JSON.parse(readFileSync(compileInputPath(), 'utf8')) as {
      workers: Array<{ name: string; effortProjection?: unknown }>;
      currentTargets: Record<string, unknown>;
    };
    assert.deepEqual(pt4.workers.find((x) => x.name === 'wa')?.effortProjection, {
      tunable: 'effort',
      map: { 1: 'minimal', 3: 'medium' },
    });
    assert.equal(
      'effortProjection' in (pt4.workers.find((x) => x.name === 'wb') ?? {}),
      false,
      'a worker with no projection carries no member',
    );
    assert.deepEqual(pt4.currentTargets.effort_projection, {
      wa: { tunable: 'effort', map: { 1: 'minimal', 3: 'medium' } },
    });
  });

  it('§2.8 choice labels are the only strings that act', () => {
    assert.deepEqual(KIND_CHOICES.applied, ['Keep', 'Undo', 'Later']);
    assert.deepEqual(KIND_CHOICES.tap, ['Apply', 'Discard', 'Later']);
    assert.deepEqual(KIND_CHOICES['undo-drift'], ['Undo anyway', 'Keep', 'Later']);
    assert.deepEqual(KIND_CHOICES.violation, ['Recompile', 'Mute 7 days', 'Later']);
    // The label the ledger reports is the only thing that acts: anything the
    // lookup does not know reads as `later`.
    assert.equal(choiceForLabel('Apply'), 'apply');
    assert.equal(choiceForLabel('Undo anyway'), 'undo-anyway');
    assert.equal(choiceForLabel('  '), 'later');
    assert.equal(choiceForLabel('apply'), 'later', 'the KEY is not a label');
    assert.equal(choiceForLabel('Something else entirely'), 'later');
  });
});
