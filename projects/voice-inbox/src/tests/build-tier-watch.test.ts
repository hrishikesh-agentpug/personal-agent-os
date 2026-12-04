/**
 * WP-J build-tier deferral policy — the vi SEAM wiring (2026-11-05):
 * runPwaMetaActions (the ONE lane PA_META harvest seam, both engine paths)
 * must hand the route carry's tier to the REAL pa validateWatchInput as
 * `servingTier`, so a build-tier turn's pure-timer watch_job is rejected with
 * the contract guidance and an ambiguous shape fails open with exactly ONE
 * build-tier-deferral row in rules-violations.jsonl. Non-build tiers and
 * decision-less dispatches arm exactly as before.
 *
 * Drives the REAL seam over the REAL pa validator + violations writer (not
 * stubs), temp PA_HOME.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, existsSync, readFileSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runPwaMetaActions, type LaneDispatch, type LaneExecutorDeps } from '../lane-executor.js';
import { runPromiseCritic } from '../../../../pa/dist/src/lib/promise-critic.js';
import { parsePaMeta, PA_META_PROTECTED_SKILLS } from '../../../../pa/dist/src/lib/pa-meta.js';
import { validateWatchInput, logAmbiguousDeferral } from '../../../../pa/dist/src/lib/watch-jobs.js';
import { resetRedactCache } from '../../../../pa/dist/src/lib/redact.js';

let TEST_HOME = '';
let TURN_LOG_HOME = '';

function readViolations(): Array<Record<string, unknown>> {
  const p = join(TEST_HOME, 'rules-violations.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function readBuildTierRows(): Array<Record<string, unknown>> {
  return readViolations().filter((r) => r.rule_id === 'build-tier-deferral');
}

/** Minimal fake child: `close` fires async with `code`; `on` chains. */
function fakeSpawnExit(code: number): unknown {
  const child = {
    stderr: { on: () => {} },
    on: (ev: string, cb: (arg?: unknown) => void) => {
      if (ev === 'close') setImmediate(() => cb(code));
      return child;
    },
    unref: () => {},
  };
  return child;
}

function makeJob(decision?: Record<string, unknown>): LaneDispatch {
  return {
    key: '0_7',
    th: 3,
    resource: 'pwa-0_7-th3',
    task_ids: ['vi-abc123def456'],
    text: 'check the thing',
    q_id: 'q1',
    started_at: new Date().toISOString(),
    ...(decision !== undefined ? { decision } : {}),
  };
}

function makeDeps(watches: Array<Record<string, unknown>>): LaneExecutorDeps {
  return {
    pa: {
      parsePaMeta,
      PA_META_PROTECTED_SKILLS,
      validateWatchInput,
      logAmbiguousDeferral,
      addWatchJob: async (input: unknown) => {
        watches.push(input as Record<string, unknown>);
        return { ok: true as const, watch: { id: 'w-test' } };
      },
      appendKbNote: async () => true,
      runPromiseCritic,
    },
    paHomeDir: TURN_LOG_HOME,
    repoRoot: TURN_LOG_HOME,
    spawnFn: (() => fakeSpawnExit(0)) as unknown as LaneExecutorDeps['spawnFn'],
    logFn: () => {},
  } as unknown as LaneExecutorDeps;
}

const NEUTRAL_REPLY = 'The watch is registered in this turn.';

function carry(tier: string): Record<string, unknown> {
  return { v: 1, tier, score: 3, chain: ['claude'], hops: [{ worker: 'claude' }] };
}

function watchMeta(description: string): string {
  return `${NEUTRAL_REPLY}\n[PA_META]: {"actions":[{"type":"watch_job","description":${JSON.stringify(description)},"check":{"type":"file_exists","path":${JSON.stringify(join(tmpdir(), 'wpj-fixtures', 'done.marker'))}}}]}`;
}

describe('WP-J build-tier watch_job seam (runPwaMetaActions)', () => {
  beforeEach(() => {
    TEST_HOME = mkdtempSync(join(tmpdir(), 'vi-build-tier-'));
    TURN_LOG_HOME = join(TEST_HOME, 'turnlog');
    mkdirSync(TURN_LOG_HOME, { recursive: true });
    process.env.PA_HOME = TEST_HOME;
    resetRedactCache();
  });

  afterEach(() => {
    resetRedactCache();
    try {
      rmSync(TEST_HOME, { recursive: true, force: true });
    } catch {
      /* windows temp cleanup is best-effort */
    }
    delete process.env.PA_HOME;
  });

  it('BUILD × pure-timer: the watch is rejected with the contract guidance, never registered', async () => {
    const watches: Array<Record<string, unknown>> = [];
    const notices = await runPwaMetaActions(makeJob(carry('rich_toolchain')), watchMeta('check again in an hour'), makeDeps(watches), () => {});
    assert.equal(watches.length, 0, 'nothing armed');
    assert.equal(notices.length, 1);
    assert.ok(notices[0].includes('_(watch_job rejected:'), notices[0]);
    assert.ok(notices[0].includes('bind the lane instead of deferring on a timer'), notices[0]);
    assert.equal(readBuildTierRows().length, 0, 'a refusal is not a violation row — it is an enforcement');
  });

  it('BUILD × external and BUILD × business-time: armed exactly as before, no violation row', async () => {
    for (const description of [
      'pa claims shows app.js as free — the claims file is the observable state',
      'the nightly deadline at 21:30 — the marker file is the record',
    ]) {
      for (const tier of ['rich_toolchain', 'deep_reasoning']) {
        const watches: Array<Record<string, unknown>> = [];
        const notices = await runPwaMetaActions(makeJob(carry(tier)), watchMeta(description), makeDeps(watches), () => {});
        assert.equal(watches.length, 1, `armed: tier ${tier}, ${description}`);
        assert.equal((watches[0] as { servingTier?: string }).servingTier, tier, 'the tier rides the candidate');
        assert.deepEqual(notices.filter((n) => n.includes('rejected')), []);
      }
      assert.equal(readBuildTierRows().length, 0);
    }
  });

  it('BUILD × ambiguous: FAILS OPEN (armed) with exactly ONE build-tier violation row', async () => {
    const watches: Array<Record<string, unknown>> = [];
    const notices = await runPwaMetaActions(makeJob(carry('deep_reasoning')), watchMeta('the design doc settles it'), makeDeps(watches), () => {});
    assert.equal(watches.length, 1, 'ambiguous fails open — the arm proceeds');
    assert.deepEqual(notices.filter((n) => n.includes('rejected')), []);
    const rows = readBuildTierRows();
    assert.equal(rows.length, 1, 'exactly one ambiguous_deferral row');
    assert.equal(rows[0].check_kind, 'ambiguous_deferral');
    assert.equal(rows[0].seam, 'watch_job');
    assert.equal(rows[0].tier, 'deep_reasoning');
    assert.equal(rows[0].chat_id, '0');
    assert.equal(rows[0].thread_id, 7);
  });

  it('NON-BUILD tier (standard): pure-timer is untouched — armed, no violation row', async () => {
    const watches: Array<Record<string, unknown>> = [];
    await runPwaMetaActions(makeJob(carry('standard')), watchMeta('check again in an hour'), makeDeps(watches), () => {});
    assert.equal(watches.length, 1, 'the policy does not bind a non-build tier');
    assert.equal(readBuildTierRows().length, 0);
  });

  it('NO decision carry (floor/legacy dispatch): pure-timer is untouched — armed', async () => {
    const watches: Array<Record<string, unknown>> = [];
    await runPwaMetaActions(makeJob(undefined), watchMeta('check again in an hour'), makeDeps(watches), () => {});
    assert.equal(watches.length, 1, 'an unknown tier fails open — today behavior');
    assert.equal(readBuildTierRows().length, 0);
  });
});
