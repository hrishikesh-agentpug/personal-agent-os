// WP-RP17 — `pa routing-policy`, the operator's terminal surface
// (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.13, §4.20).
//
// REAL: the command's own argv grammar, its exit codes, its stderr discipline,
// the policy-file writers (`appendPolicyText`/`replacePolicyText`), the PT3
// bookkeeping row, the archive-line predicate, and — in CL15 — the REAL static
// grid over a REAL parsed config.
// FAKE: the ledger read, the archive text, the cycle tick, the decide funnel,
// the grid and the quota store — each behind its own dep, which is exactly what
// the WP's test table names ("in-process command, injected ledger/archive
// readers").
//
// FIXTURE TIMES are literals (§1): NOW = 2026-01-07T07:00:00Z, reached only
// through the injected clock. Synthetic ids only.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfigText } from '../src/config.js';
import type { PaConfig } from '../src/types.js';
import {
  NO_RECENT_WORDS,
  ROUTING_POLICY_USAGE,
  TOPIC_WORDS_MAX_AGE_MS,
  routingPolicyCommand,
  type RoutingPolicyCommandDeps,
} from '../src/commands/routing-policy-cmd.js';
import { readPolicyFile } from '../src/lib/model-router/policy/text.js';
import { readPolicyState, mutatePolicyState } from '../src/lib/model-router/policy/store.js';
import type { DecideDeps, DecideInput, DecisionOutcome } from '../src/lib/model-router/policy/decide.js';
import type { GridInput, GridReport } from '../src/lib/model-router/policy/simulate.js';
import type { QuotaStateFile } from '../src/lib/model-router/quota-headroom.js';
import type { VoiceInboxTaskRequest } from '../src/lib/voice-inbox-ledger.js';
import { createTempPaHome, cleanup } from './helpers.js';

const NOW = new Date('2026-01-07T07:00:00Z');
const NOW_MS = NOW.getTime();
const MINUTE = 60_000;

// ---------------------------------------------------------------------------
// The fixture
// ---------------------------------------------------------------------------

/**
 * A REAL config.yaml the command parses for itself (no injected loader).
 * The table carries a `rich_toolchain/5` row and puts `wa` LAST, mirroring the
 * proven RP14 e2e fixture: without a 5-tier row some weekend/peak cells are
 * unresolvable and A0a fails, and a last-placed `wa` is what the `wa-last`
 * assertion (try-last) requires.
 */
function fixtureConfig(): string {
  return `model_router:
  sticky: true
  policy:
    enabled: true
  zai_workers: [wa]
  table:
    - worker: wc
      max_tier: rich_toolchain
      max_score: 5
      model: mc
    - worker: wb
      max_tier: standard
      max_score: 4
      model: mb
    - worker: wa
      max_tier: quick_lookup
      max_score: 2
      model: ma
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
`;
}

function parsedConfig(dir: string): PaConfig {
  const p = join(dir, 'config.yaml');
  return parseConfigText(readFileSync(p, 'utf8'), p);
}

let home = '';

beforeEach(async () => {
  home = await createTempPaHome();
  writeFileSync(join(home, 'config.yaml'), fixtureConfig(), 'utf8');
});

afterEach(async () => {
  await cleanup(home);
});

/** Collected stdout/stderr + the deps every test needs (a real config, a real
 *  policy file read through the real helper). */
function harness(over: Partial<RoutingPolicyCommandDeps> = {}): {
  out: string[];
  err: string[];
  deps: RoutingPolicyCommandDeps;
} {
  const out: string[] = [];
  const err: string[] = [];
  const dir = home;
  const deps: RoutingPolicyCommandDeps = {
    print: (line) => out.push(line),
    printErr: (line) => err.push(line),
    clock: () => NOW_MS,
    loadConfig: async () => parsedConfig(dir),
    ...over,
  };
  return { out, err, deps };
}

function ledger(rows: Record<string, VoiceInboxTaskRequest>): (ids: readonly string[]) => Map<string, VoiceInboxTaskRequest> {
  return (ids) => {
    const out = new Map<string, VoiceInboxTaskRequest>();
    for (const id of ids) {
      const row = rows[id];
      if (row) out.set(id, row);
    }
    return out;
  };
}

/** One archive line. `ageMin` is minutes BEFORE NOW. */
function historyLine(over: Record<string, unknown> & { ageMin?: number }): string {
  const { ageMin = 1, ...rest } = over;
  return JSON.stringify({
    timestamp: new Date(NOW_MS - ageMin * MINUTE).toISOString(),
    role: 'user',
    thread_id: 5001,
    chat_id: -1001234567890,
    text: '',
    ...rest,
  });
}

// ---------------------------------------------------------------------------
// CL1–CL7 — the text the command writes
// ---------------------------------------------------------------------------

describe('pa routing-policy — the operator\'s own words (CL1-CL7)', () => {
  it('CL1: append --task writes the ledger request text verbatim', async () => {
    const words = 'Never use devin on weekday mornings.\n\nPrefer claude for quick asks.';
    const { out, err, deps } = harness({
      readTaskRequests: ledger({ 'vi-0123456789ab': { source: 'text', requestText: words, transcript: null } }),
    });

    const code = await routingPolicyCommand(['append', '--task', 'vi-0123456789ab'], deps);

    assert.equal(code, 0);
    assert.deepEqual(err, []);
    const file = await readPolicyFile(join(home, 'routing-policy.md'));
    assert.equal(file.normalized, words.trim());
    const state = await readPolicyState();
    assert.equal(state.appends.length, 1);
    assert.deepEqual(
      { via: state.appends[0].via, ref: state.appends[0].ref, chars: state.appends[0].chars },
      { via: 'task', ref: 'vi-0123456789ab', chars: words.trim().length },
    );
    assert.equal(out.length, 1);
  });

  it('CL2: append --task writes a voice row\'s transcript when its request text is empty', async () => {
    const spoken = 'Try agy last at peak hours.';
    const { deps } = harness({
      readTaskRequests: ledger({
        'vi-0123456789ab': { source: 'voice', requestText: '   ', transcript: spoken },
      }),
    });

    const code = await routingPolicyCommand(['append', '--task', 'vi-0123456789ab'], deps);

    assert.equal(code, 0);
    const file = await readPolicyFile(join(home, 'routing-policy.md'));
    assert.equal(file.normalized, spoken);
  });

  it('CL3: --topic picks the newest role:user line of that thread with no via', async () => {
    const archive = [
      historyLine({ text: 'older words', ageMin: 9 }),
      historyLine({ text: 'newest words', ageMin: 2 }),
      // Same thread, newer still — but a synthetic turn, so it never counts.
      historyLine({ text: 'a button press', ageMin: 1, via: 'button' }),
      // Another thread entirely.
      historyLine({ text: 'other thread', ageMin: 1, thread_id: 5002 }),
      // An assistant turn in this thread.
      historyLine({ text: 'assistant words', ageMin: 1, role: 'assistant' }),
    ].join('\n');
    const { deps } = harness({ readArchiveText: async () => archive });

    const code = await routingPolicyCommand(
      ['append', '--topic', '-1001234567890_5001'],
      deps,
    );

    assert.equal(code, 0);
    const file = await readPolicyFile(join(home, 'routing-policy.md'));
    assert.equal(file.normalized, 'newest words');
    const state = await readPolicyState();
    assert.equal(state.appends[0].via, 'topic');
    assert.equal(state.appends[0].ref, '-1001234567890_5001');
  });

  it('CL4: --topic refuses a line older than 30 minutes with the pinned line on stderr', async () => {
    const archive = historyLine({ text: 'stale words', ageMin: 31 });
    const { out, err, deps } = harness({ readArchiveText: async () => archive });

    const code = await routingPolicyCommand(['append', '--topic', '-1001234567890_5001'], deps);

    assert.equal(code, 1);
    assert.deepEqual(err, [NO_RECENT_WORDS]);
    assert.equal(NO_RECENT_WORDS, 'no recent operator words in that conversation');
    assert.deepEqual(out, []);
    // Nothing was written.
    const file = await readPolicyFile(join(home, 'routing-policy.md'));
    assert.equal(file.normalized, '');
    assert.equal((await readPolicyState()).appends.length, 0);
  });

  it('CL4b: --topic accepts a line exactly 30 minutes old (the window is inclusive)', async () => {
    const archive = historyLine({ text: 'just in time', ageMin: TOPIC_WORDS_MAX_AGE_MS / MINUTE });
    const { deps } = harness({ readArchiveText: async () => archive });

    const code = await routingPolicyCommand(['append', '--topic', '-1001234567890_5001'], deps);

    assert.equal(code, 0);
    const file = await readPolicyFile(join(home, 'routing-policy.md'));
    assert.equal(file.normalized, 'just in time');
  });

  it('CL5: --topic refuses when the thread has no operator words at all', async () => {
    const archive = historyLine({ text: 'a button press', ageMin: 1, via: 'button' });
    const { err, deps } = harness({ readArchiveText: async () => archive });

    const code = await routingPolicyCommand(['append', '--topic', '-1001234567890_5001'], deps);

    assert.equal(code, 1);
    assert.deepEqual(err, [NO_RECENT_WORDS]);
  });

  it('CL6: append --stdin writes stdin verbatim', async () => {
    const { deps } = harness({ readStdin: async () => 'Keep 30% of my codex quota.\n' });

    const code = await routingPolicyCommand(['append', '--stdin'], deps);

    assert.equal(code, 0);
    const file = await readPolicyFile(join(home, 'routing-policy.md'));
    assert.equal(file.normalized, 'Keep 30% of my codex quota.');
    assert.equal((await readPolicyState()).appends[0].via, 'stdin');
  });

  it('CL7: replace swaps the whole body after any front-matter and keeps the block', async () => {
    const path = join(home, 'routing-policy.md');
    writeFileSync(path, '---\nupdated: 2026-01-01\n---\n\nOld words.\n', 'utf8');
    const { deps } = harness({ readStdin: async () => 'New words.\n' });

    const code = await routingPolicyCommand(['replace', '--stdin'], deps);

    assert.equal(code, 0);
    const file = await readPolicyFile(path);
    assert.equal(file.normalized, 'New words.');
    assert.ok(file.raw.startsWith('---\n'), file.raw);
    assert.match(file.raw, /^updated: \d{4}-\d{2}-\d{2}$/m);
  });

  it('CL7b: append adds to what is already there', async () => {
    const path = join(home, 'routing-policy.md');
    writeFileSync(path, 'First words.\n', 'utf8');
    const { deps } = harness({ readStdin: async () => 'Second words.' });

    assert.equal(await routingPolicyCommand(['append', '--stdin'], deps), 0);

    assert.equal(readFileSync(path, 'utf8'), 'First words.\n\nSecond words.\n');
    assert.equal((await readPolicyFile(path)).normalized, 'First words.\n\nSecond words.');
  });

  it('CL7c: a task the ledger does not know is refused, never invented', async () => {
    const { err, deps } = harness({ readTaskRequests: ledger({}) });

    const code = await routingPolicyCommand(['append', '--task', 'vi-0123456789ab'], deps);

    assert.equal(code, 1);
    assert.equal(err.length, 1);
    assert.equal(err[0].includes('\n'), false, err[0]);
  });
});

/** PT2 with one operator assertion, written for real. */
function writeArtifactFixture(): void {
  writeFileSync(
    join(home, 'routing-policy-compiled.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      policyHash: 'a'.repeat(64),
      targetsHash: 'b'.repeat(64),
      compiledAt: NOW.toISOString(),
      worker: null,
      model: null,
      understanding: ['wa last on weekday mornings'],
      delta: { set: [], remove: [] },
      assertions: [
        {
          id: 'wa-last',
          kind: 'try-last',
          params: { worker: 'wa', when: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 } },
          text: 'wa is only a weekday-morning fallback',
          strength: 'hard',
        },
      ],
      unexpressible: [],
      dropsLegacyPeak: null,
    })}\n`,
    'utf8',
  );
}

// ---------------------------------------------------------------------------
// CL8 — usage
// ---------------------------------------------------------------------------

describe('pa routing-policy — usage (CL8)', () => {
  it('CL8: a usage error prints the usage text on stderr and exits 2', async () => {
    const cases: string[][] = [
      [],
      ['help'],
      ['--help'],
      ['nonsense'],
      ['append'],
      ['append', '--stdin', '--task', 'vi-0123456789ab'],
      ['replace'],
      ['undo'],
      ['mute'],
      ['undo', 'ra-0123456789ab', '--force-snapshot', '--task', 'vi-0123456789ab'],
      ['undo', 'ra-0123456789ab', '--force', '--force-snapshot'],
      ['keep', 'ra-0123456789ab', '--force-snapshot'],
      ['append', '--stdin', '--force'],
      ['show', '--json'],
      ['status', '--json', '--nonsense'],
      ['check', 'extra'],
    ];
    for (const args of cases) {
      let decided = 0;
      const { out, err, deps } = harness({ decide: async () => { decided += 1; return { status: 'applied', text: 'x' }; } });
      const code = await routingPolicyCommand(args, deps);
      assert.equal(code, 2, `args=${JSON.stringify(args)}`);
      assert.deepEqual(out, [], `args=${JSON.stringify(args)}`);
      assert.equal(err.join('\n'), ROUTING_POLICY_USAGE, `args=${JSON.stringify(args)}`);
      assert.equal(decided, 0, `args=${JSON.stringify(args)}`);
    }
  });

  it('CL8b: the usage text is the SPEC §2.13 text, byte for byte', () => {
    assert.equal(
      ROUTING_POLICY_USAGE,
      [
        'Usage: pa routing-policy show',
        '       pa routing-policy status [--json]',
        '       pa routing-policy append (--task <vi-id> | --topic <chatId>_<threadId> | --stdin)',
        '       pa routing-policy replace (--task <vi-id> | --topic <chatId>_<threadId> | --stdin)',
        '       pa routing-policy compile',
        '       pa routing-policy check [--json]',
        '       pa routing-policy keep|undo|apply|discard <ra-id> [--force] [--force-snapshot]',
        '       pa routing-policy recompile',
        '       pa routing-policy mute <assertion-id>',
      ].join('\n'),
    );
  });
});

// ---------------------------------------------------------------------------
// CL9–CL13 — every decision verb goes through the ONE funnel
// ---------------------------------------------------------------------------

describe('pa routing-policy — the decision funnel (CL9-CL13)', () => {
  function spy(outcome: DecisionOutcome = { status: 'applied', text: 'Undone. Your routing settings are back to what they were.' }) {
    const seen: DecideInput[] = [];
    const decide = async (input: DecideInput, deps?: DecideDeps): Promise<DecisionOutcome> => {
      seen.push(input);
      void deps;
      return outcome;
    };
    return { seen, decide };
  }

  it('CL9: undo ra-… routes through decideRoutingPolicy with via cli', async () => {
    const { seen, decide } = spy();
    const { out, err, deps } = harness({ decide });

    const code = await routingPolicyCommand(['undo', 'ra-0123456789ab'], deps);

    assert.equal(code, 0);
    assert.deepEqual(seen, [{ kind: 'applied', key: 'ra-0123456789ab', choice: 'undo', via: 'cli' }]);
    assert.deepEqual(err, []);
    assert.equal(out.length, 1);
    assert.match(out[0], /routing settings are back to what they were/);
  });

  it('CL10: undo --force is the undo-anyway choice on the undo-drift card', async () => {
    const { seen, decide } = spy({ status: 'applied', text: 'Undone, including the later changes to those same settings.' });
    const { deps } = harness({ decide });

    const code = await routingPolicyCommand(['undo', 'ra-0123456789ab', '--force'], deps);

    assert.equal(code, 0);
    assert.deepEqual(seen, [
      { kind: 'undo-drift', key: 'ra-0123456789ab', choice: 'undo-anyway', via: 'cli' },
    ]);
  });

  it('CL11: undo --force-snapshot restores PT6 through the same funnel', async () => {
    let undoOpts: Record<string, boolean> = {};
    const undo = async (_id: string, opts: Record<string, boolean> = {}) => {
      undoOpts = opts;
      return { status: 'applied' as const };
    };
    const seen: DecideInput[] = [];
    const { deps } = harness({
      // The funnel the CLI builds must reach the restore: the spy calls the
      // `undo` dep it was handed, exactly as decide.ts does.
      decide: async (input, d) => {
        seen.push(input);
        await d?.undo?.(input.key, { force: false });
        return { status: 'applied', text: 'Undone. Your routing settings are back to what they were.' };
      },
      undo,
    });

    const code = await routingPolicyCommand(['undo', 'ra-0123456789ab', '--force-snapshot'], deps);

    assert.equal(code, 0);
    assert.deepEqual(seen, [{ kind: 'applied', key: 'ra-0123456789ab', choice: 'undo', via: 'cli' }]);
    assert.equal(undoOpts.forceSnapshot, true);
  });

  it('CL12: keep/apply/discard/mute route through the funnel with the pinned keys', async () => {
    const cases: Array<{ args: string[]; input: DecideInput }> = [
      { args: ['keep', 'ra-0123456789ab'], input: { kind: 'applied', key: 'ra-0123456789ab', choice: 'keep', via: 'cli' } },
      { args: ['apply', 'ra-0123456789ab'], input: { kind: 'tap', key: 'ra-0123456789ab', choice: 'apply', via: 'cli' } },
      { args: ['discard', 'ra-0123456789ab'], input: { kind: 'tap', key: 'ra-0123456789ab', choice: 'discard', via: 'cli' } },
    ];
    for (const c of cases) {
      const { seen, decide } = spy();
      const { deps } = harness({ decide });
      const code = await routingPolicyCommand(c.args, deps);
      assert.equal(code, 0, JSON.stringify(c.args));
      assert.deepEqual(seen, [c.input], JSON.stringify(c.args));
    }
  });

  it('CL12b: mute <assertion-id> finds the open violation card and mutes through it', async () => {
    // A pending violation card (PT3) carrying assertion `wd-weekend`.
    await mutatePolicyState((s) => {
      s.cards.push({
        kind: 'violation',
        key: 'rv-abcdef012345',
        requestId: 'ir-0123456789ab',
        taskId: 'vi-0123456789ab',
        tenantId: null,
        conversationId: null,
        openedAt: NOW.toISOString(),
        status: 'pending',
        assertionIds: ['wd-weekend'],
      });
    });
    const { seen, decide } = spy({ status: 'applied', text: 'Muted for 7 days.' });
    const { deps } = harness({ decide });

    const code = await routingPolicyCommand(['mute', 'wd-weekend'], deps);

    assert.equal(code, 0);
    assert.deepEqual(seen, [{ kind: 'violation', key: 'rv-abcdef012345', choice: 'mute', via: 'cli' }]);
  });

  it('CL12c: an assertion id no open card names is refused, one line on stderr', async () => {
    const { seen, decide } = spy();
    const { err, deps } = harness({ decide });

    const code = await routingPolicyCommand(['mute', 'wd-weekend'], deps);

    assert.equal(code, 1);
    assert.deepEqual(seen, []);
    assert.equal(err.length, 1);
    assert.equal(err[0].includes('\n'), false, err[0]);
  });

  it('CL13: recompile goes through the funnel when given an id, and sets forceCompile when bare', async () => {
    const { seen, decide } = spy({ status: 'applied', text: 'Recompiling from your policy.' });
    const withId = harness({ decide });
    assert.equal(await routingPolicyCommand(['recompile', 'rv-abcdef012345'], withId.deps), 0);
    assert.deepEqual(seen, [{ kind: 'violation', key: 'rv-abcdef012345', choice: 'recompile', via: 'cli' }]);

    let ticks = 0;
    const bare = harness({ runCycle: async () => { ticks += 1; return { touched: 0 }; } });
    assert.equal(await routingPolicyCommand(['recompile'], bare.deps), 0);
    assert.equal((await readPolicyState()).forceCompile, true);
    // `recompile` arms the flag; the 5-minute cycle tick does the work (`compile`
    // is the verb that runs a tick now).
    assert.equal(ticks, 0);
    assert.deepEqual(bare.out, ['Recompiling from your policy.']);
  });

  it('CL13b: a refusal exits 1 with one plain line on stderr and nothing on stdout', async () => {
    const { out, err, deps } = harness({
      decide: async () => ({ status: 'refused', text: 'That could not be done, so nothing changed. (the settings moved after this was applied.)' }),
    });

    const code = await routingPolicyCommand(['undo', 'ra-0123456789ab'], deps);

    assert.equal(code, 1);
    assert.deepEqual(out, []);
    assert.equal(err.length, 1);
    assert.equal(err[0].includes('\n'), false, err[0]);
  });
});

// ---------------------------------------------------------------------------
// CL14–CL15 — check
// ---------------------------------------------------------------------------

describe('pa routing-policy — check (CL14-CL15)', () => {
  function gridReport(passed: boolean): GridReport {
    return {
      cells: 24,
      passed,
      failed: passed ? [] : [{ assertionId: 'wa-last', cellKey: 'quick_lookup/2/2026-01-07T07:00:00.000Z/M0/neutral/-', chosen: 'wa', chain: ['wa', 'wb'] }],
      unresolvable: [],
      counts: { routed: 24, failOpen: 0, rung2: 0 },
    };
  }

  it('CL14: check exits 1 on a failing fixture and 0 on a passing one', async () => {
    const inputs: GridInput[] = [];
    const failDeps = harness({ grid: async (input: GridInput) => { inputs.push(input); return gridReport(false); } });
    const failCode = await routingPolicyCommand(['check'], failDeps.deps);
    assert.equal(failCode, 1);
    assert.equal(failDeps.err.length, 1);
    assert.equal(failDeps.out.length, 0);

    const pass = harness({ grid: async () => gridReport(true) });
    const passCode = await routingPolicyCommand(['check'], pass.deps);
    assert.equal(passCode, 0);
    assert.deepEqual(pass.err, []);
    assert.ok(pass.out.length > 0);

    // The grid ran against the CURRENT config, with the PT2 assertions.
    const input = inputs[0];
    assert.equal(input.proposed.model_router?.table?.length, 3);
    assert.equal(input.current.model_router?.table?.length, 3);
    assert.equal(input.proposed, input.current, 'check judges the config as it stands, not a proposal');
    assert.deepEqual(input.assertions, [], 'no compiled artifact in this fixture');
    assert.equal(typeof input.nowMs(), 'number');
  });

  it('CL14b: check --json prints the report as JSON on stdout', async () => {
    const { out, deps } = harness({ grid: async () => gridReport(true) });

    const code = await routingPolicyCommand(['check', '--json'], deps);

    assert.equal(code, 0);
    const parsed = JSON.parse(out.join('\n')) as GridReport;
    assert.equal(parsed.passed, true);
    assert.equal(parsed.cells, 24);
  });

  it('CL14c: check uses the PT2 assertions and names the first that did not hold', async () => {
    writeArtifactFixture();
    let seen: GridInput | null = null;
    const { out, err, deps } = harness({
      grid: async (input) => {
        seen = input;
        return gridReport(false);
      },
    });

    const code = await routingPolicyCommand(['check'], deps);

    assert.equal(code, 1);
    assert.deepEqual((seen as unknown as GridInput).assertions.map((a) => a.id), ['wa-last']);
    assert.deepEqual(out, [], 'a refusal puts nothing on stdout');
    assert.equal(err.length, 1, 'one plain line on stderr');
    assert.match(err[0], /^1 of 1 rules did not hold/);
    assert.match(err[0], /wa is only a weekday-morning fallback/);
  });

  it('CL14d2: check --json exits 1 on a failing grid, with the report on stdout', async () => {
    const { out, err, deps } = harness({ grid: async () => gridReport(false) });

    const code = await routingPolicyCommand(['check', '--json'], deps);

    assert.equal(code, 1);
    assert.deepEqual(err, [], 'the JSON report is the result; stderr carries nothing');
    assert.equal((JSON.parse(out.join('\n')) as GridReport).passed, false);
  });

  it('CL14d: a passing check reports TB4 with the real rule and situation counts', async () => {
    writeArtifactFixture();
    let seen: GridInput | null = null;
    const { out, err, deps } = harness({
      grid: async (input) => {
        seen = input;
        return { ...gridReport(true), cells: 96 };
      },
    });

    const code = await routingPolicyCommand(['check'], deps);

    assert.equal(code, 0);
    assert.deepEqual(err, []);
    assert.equal(out.join('\n'), 'I checked 1 rules against 96 situations and all of them held.');
    assert.equal((seen as unknown as GridInput).policyText, '', 'PT1 is empty in this fixture');
  });

  it('CL15: check runs the REAL static grid over the real config', async () => {
    const { out, err, deps } = harness();
    writeFileSync(join(home, 'routing-policy.md'), 'Try wa last on weekday mornings.\n', 'utf8');
    writeArtifactFixture();

    const code = await routingPolicyCommand(['check', '--json'], deps);

    assert.equal(code, 0, `err=${err.join(' | ')}`);
    const report = JSON.parse(out.join('\n')) as GridReport;
    assert.equal(report.passed, true, JSON.stringify(report.failed.slice(0, 3)));
    assert.ok(report.cells > 0, 'the real grid planned cells');
    assert.ok(report.counts.routed > 0, 'the real router resolved cells through routeTurn');
  });
});

// ---------------------------------------------------------------------------
// CL16 — compile
// ---------------------------------------------------------------------------

describe('pa routing-policy — compile (CL16)', () => {
  it('CL16: compile sets forceCompile and runs exactly one cycle tick in process', async () => {
    let ticks = 0;
    let lockHeld = false;
    let forceAtTick: boolean | null = null;
    const { out, err, deps } = harness({
      runCycle: async () => {
        ticks += 1;
        forceAtTick = (await readPolicyState()).forceCompile;
        return { touched: 1, detail: { compile: 'spawned' } };
      },
      withLock: async (fn) => {
        lockHeld = true;
        try {
          return await fn();
        } finally {
          lockHeld = false;
        }
      },
    });

    const code = await routingPolicyCommand(['compile'], deps);

    assert.equal(code, 0);
    assert.equal(ticks, 1);
    assert.equal(forceAtTick, true, 'forceCompile is set BEFORE the tick, so the tick compiles');
    assert.equal(lockHeld, false, 'LK1 is released before the tick runs');
    assert.deepEqual(err, []);
    assert.match(out.join('\n'), /compile/i);
  });

  it('CL16b: a cycle tick that reports the policy is off says so and still exits 0', async () => {
    const { out, deps } = harness({ runCycle: async () => ({ touched: 0, detail: { skipped: 'disabled' } }) });

    const code = await routingPolicyCommand(['compile'], deps);

    assert.equal(code, 0);
    assert.match(out.join('\n'), /not enabled/i);
  });
});

// ---------------------------------------------------------------------------
// CL17–CL20 — status, show, defaults
// ---------------------------------------------------------------------------

describe('pa routing-policy — status and show (CL17-CL20)', () => {
  it('CL17: status --json prints the pinned schema and parses', async () => {
    await mutatePolicyState((s) => {
      s.lastCompiledPolicyHash = 'c'.repeat(64);
      s.expectedTargetsHash = 'd'.repeat(64);
      s.compile = { startedAt: NOW.toISOString(), pid: null, policyHash: 'c'.repeat(64), targetsHash: 'd'.repeat(64), attempt: 1 };
      s.cards.push({
        kind: 'applied',
        key: 'ra-0123456789ab',
        requestId: 'ir-0123456789ab',
        taskId: 'vi-0123456789ab',
        tenantId: null,
        conversationId: null,
        openedAt: NOW.toISOString(),
        status: 'pending',
      });
      s.cards.push({
        kind: 'notice',
        key: 'ra-999999999999',
        requestId: null,
        taskId: null,
        tenantId: null,
        conversationId: null,
        openedAt: NOW.toISOString(),
        status: 'closed',
      });
      s.mutes = { 'wd-weekend': '2026-01-14T07:00:00.000Z' };
    });
    writeFileSync(join(home, 'routing-policy.md'), 'Try wa last.\n', 'utf8');
    const quota: Record<string, QuotaStateFile> = {
      wa: {
        schemaVersion: 1,
        worker: 'wa',
        at: NOW.toISOString(),
        source: 'provider-api',
        windows: [{ minutes: 300, label: 'five_hour', usedPct: 40, resetsAt: '2026-01-07T09:00:00.000Z' }],
        headroom: 0.6,
        confidence: 'measured',
      },
      wb: {
        schemaVersion: 1,
        worker: 'wb',
        at: '2026-01-01T00:00:00.000Z',
        source: 'estimate',
        windows: [],
        headroom: 0.9,
        confidence: 'estimated',
      },
    };
    const { out, err, deps } = harness({ readQuotaStates: async () => quota });

    const code = await routingPolicyCommand(['status', '--json'], deps);

    assert.equal(code, 0);
    assert.deepEqual(err, []);
    const parsed = JSON.parse(out.join('\n')) as Record<string, unknown>;
    for (const key of [
      'enabled',
      'policyHash',
      'lastCompiledPolicyHash',
      'expectedTargetsHash',
      'currentTargetsHash',
      'drift',
      'compile',
      'pendingCards',
      'recentApplies',
      'mutes',
      'quota',
    ]) {
      assert.ok(key in parsed, `missing ${key}: ${Object.keys(parsed).join(',')}`);
    }
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.lastCompiledPolicyHash, 'c'.repeat(64));
    assert.equal(parsed.expectedTargetsHash, 'd'.repeat(64));
    assert.equal(typeof parsed.currentTargetsHash, 'string');
    assert.equal(parsed.drift, true, 'expected != current is drift');
    assert.equal((parsed.compile as { attempt: number }).attempt, 1);
    assert.equal((parsed.pendingCards as unknown[]).length, 1, 'only pending cards');
    assert.deepEqual(parsed.mutes, { 'wd-weekend': '2026-01-14T07:00:00.000Z' });
    assert.deepEqual(parsed.quota, {
      wa: { source: 'provider-api', headroom: 0.6, at: NOW.toISOString() },
      // Six days stale, past the estimate freshness limit: headroom reads unknown.
      wb: { source: 'estimate', headroom: 'unknown', at: '2026-01-01T00:00:00.000Z' },
    });
    assert.ok(Array.isArray(parsed.recentApplies));
  });

  it('CL17b: status lists at most five applies, newest first', async () => {
    const dir = join(home, 'routing-policy', 'applies');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 7; i++) {
      writeFileSync(
        join(dir, `ra-00000000000${i}.json`),
        `${JSON.stringify({
          schemaVersion: 1,
          id: `ra-00000000000${i}`,
          at: new Date(NOW_MS - i * MINUTE).toISOString(),
          policyHash: 'a'.repeat(64),
          compiledTargetsHash: 'b'.repeat(64),
          preTargetsHash: 'b'.repeat(64),
          postTargetsHash: 'c'.repeat(64),
          ops: [],
          snapshot: `snapshots/ra-00000000000${i}.yaml`,
          cardKind: 'applied',
          status: 'applied',
        })}\n`,
        'utf8',
      );
    }
    const { out, deps } = harness();

    assert.equal(await routingPolicyCommand(['status', '--json'], deps), 0);
    const parsed = JSON.parse(out.join('\n')) as { recentApplies: Array<{ id: string }> };
    assert.equal(parsed.recentApplies.length, 5);
    assert.deepEqual(
      parsed.recentApplies.map((r) => r.id),
      ['ra-000000000000', 'ra-000000000001', 'ra-000000000002', 'ra-000000000003', 'ra-000000000004'],
    );
  });

  it('CL17d: status reports NO drift once the baseline matches the settings as they stand', async () => {
    const first = harness();
    assert.equal(await routingPolicyCommand(['status', '--json'], first.deps), 0);
    const baseline = (JSON.parse(first.out.join('\n')) as { currentTargetsHash: string }).currentTargetsHash;

    await mutatePolicyState((s) => {
      s.expectedTargetsHash = baseline;
    });

    const { out, deps } = harness();
    assert.equal(await routingPolicyCommand(['status', '--json'], deps), 0);
    const parsed = JSON.parse(out.join('\n')) as Record<string, unknown>;
    assert.equal(parsed.expectedTargetsHash, baseline);
    assert.equal(parsed.drift, false, 'expected == current is not drift');

    const plain = harness();
    assert.equal(await routingPolicyCommand(['status'], plain.deps), 0);
    assert.match(plain.out.join('\n'), /in sync/);
  });

  it('CL17e: no baseline at all is not drift either', async () => {
    const { out, deps } = harness();

    assert.equal(await routingPolicyCommand(['status', '--json'], deps), 0);
    const parsed = JSON.parse(out.join('\n')) as Record<string, unknown>;
    assert.equal(parsed.expectedTargetsHash, null);
    assert.equal(parsed.drift, false);

    const plain = harness();
    assert.equal(await routingPolicyCommand(['status'], plain.deps), 0);
    assert.match(plain.out.join('\n'), /no baseline yet/);
  });

  it('CL17c: status without --json prints a plain summary a person can read', async () => {
    const { out, deps } = harness();

    const code = await routingPolicyCommand(['status'], deps);

    assert.equal(code, 0);
    const text = out.join('\n');
    assert.match(text, /routing policy/i);
    assert.match(text, /enabled/i);
  });

  it('CL18: show prints the operator\'s own policy text', async () => {
    writeFileSync(join(home, 'routing-policy.md'), '---\nupdated: 2026-01-02\n---\n\nNever use devin.\n', 'utf8');
    const { out, deps } = harness();

    const code = await routingPolicyCommand(['show'], deps);

    assert.equal(code, 0);
    assert.equal(out.join('\n'), 'Never use devin.');
  });

  it('CL18b: show says plainly that there is no policy yet', async () => {
    const { out, deps } = harness();

    const code = await routingPolicyCommand(['show'], deps);

    assert.equal(code, 0);
    assert.match(out.join('\n'), /no routing policy/i);
  });

  it('CL19: the default seams resolve under a temp PA_HOME (no injected readers at all)', async () => {
    writeFileSync(join(home, 'routing-policy.md'), 'Default-path words.\n', 'utf8');
    writeFileSync(
      join(home, 'conversation-history.jsonl'),
      `${historyLine({ text: 'Default-path words from the archive.', ageMin: 3 })}\n`,
      'utf8',
    );
    const out: string[] = [];
    const err: string[] = [];
    const code = await routingPolicyCommand(['append', '--topic', '-1001234567890_5001'], {
      print: (line) => out.push(line),
      printErr: (line) => err.push(line),
      clock: () => NOW_MS,
    });

    assert.equal(code, 0, `out=${out.join(' | ')} err=${err.join(' | ')}`);
    assert.equal((await readPolicyFile(join(home, 'routing-policy.md'))).normalized.includes('Default-path words from the archive.'), true);
  });

  it('CL20: the policy path follows config, and the 30-minute window is the pinned one', async () => {
    const custom = join(home, 'custom-policy.md');
    const { out, deps } = harness({ readStdin: async () => 'Custom-path words.' });
    writeFileSync(join(home, 'config.yaml'), fixtureConfig().replace('  policy:\n    enabled: true\n', `  policy:\n    enabled: true\n    path: ${custom.replace(/\\/g, '/')}\n`), 'utf8');

    assert.equal(await routingPolicyCommand(['append', '--stdin'], deps), 0);
    assert.equal((await readPolicyFile(custom)).normalized, 'Custom-path words.');
    assert.equal(TOPIC_WORDS_MAX_AGE_MS, 30 * MINUTE);
  });
});