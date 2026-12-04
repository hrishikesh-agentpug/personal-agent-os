// dispatch-durability 2026-10-22 WP-16 (=16b), repaired 2026-10-23 (wp-dd16fix).
//
// §16(b) + its 18:57 follow-up: an OPERATOR-facing turn must not blindly
// re-probe a worker whose LAST classification/outcome was quota exhaustion
// with no success since. Background turns may still probe it (a successful
// probe clears the fault streak and un-skips the worker).
//
// KNOWN-BAD (the mutants each SE test fails on — see the wp-dd16fix report):
//  * the pre-fix predicate returned true for ANY live fault streak, so SE2
//    (usage-limit-session) and SE4 (cleared cooldown) failed;
//  * the pre-fix skip sat INSIDE the `!available` branch, so a worker whose
//    `check` passes (every real worker: agy's check is `where agy.cmd`) was
//    never skipped — SE6 fails on that shape;
//  * ignoring the first-output-deadline outcome breaks SE8; dropping the
//    admission-class gate breaks SE7.

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { runWithFailover, clearRateLimitCache } from '../src/workers.js';
import {
  recordRateLimit,
  getWorkerCooldown,
  getWorkerFaultStreak,
  clearWorkerFaultStreak,
  clearWorkerCooldown,
  recordWorkerFault,
  isWorkerQuotaExhaustedWithNoSuccess,
  DEFAULT_COOLDOWN_MINUTES,
  WORKER_FAULT_STREAK_WINDOW_MS,
  FIRST_OUTPUT_DEADLINE_OUTCOME_MARKER,
} from '../src/rate-limits.js';
import { flushLog } from '../src/lib/log.js';
import type { FailoverNotifyPayload } from '../src/types.js';

// handleSkillResult's failure path fires notifyUser.
process.env.PA_NOTIFY_DISABLED = '1';

let tempDir: string;
let scriptDir: string;
let markerPath: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  clearRateLimitCache();
  scriptDir = join(tmpdir(), `pa-test-skip-exhausted-${Date.now()}-${Math.floor(process.hrtime()[1] % 100000)}`);
  await mkdir(scriptDir, { recursive: true });
  markerPath = join(scriptDir, 'marker.txt');
});

afterEach(async () => {
  await flushLog();
  await cleanup(tempDir);
  clearRateLimitCache();
  try { await rm(scriptDir, { recursive: true, force: true }); } catch { /* scratch */ }
});

function workerRecord(name: string, priority: number, command: string, args: string[], check: string) {
  return { name, command, args, check, priority, rate_limit_patterns: [] };
}

/** A fake worker: appends `ran:<name>` to the marker, prints `ran <name>`. */
async function writeWorkerStub(name: string): Promise<string> {
  const path = join(scriptDir, `${name}-work.js`);
  await writeFile(path, [
    'const fs = require("fs");',
    `fs.appendFileSync(${JSON.stringify(markerPath)}, "ran:${name}\\n");`,
    `process.stdout.write("ran ${name}");`,
  ].join('\n'), 'utf8');
  return path;
}

/** A passing check that LEAVES A TRACE — the proof a probe happened (or did not). */
async function writeCheckStub(name: string): Promise<string> {
  const path = join(scriptDir, `${name}-check.js`);
  await writeFile(path, [
    'const fs = require("fs");',
    `fs.appendFileSync(${JSON.stringify(markerPath)}, "check:${name}\\n");`,
  ].join('\n'), 'utf8');
  return path;
}

async function markerLines(): Promise<string[]> {
  try {
    return (await readFile(markerPath, 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Seed the durable last-outcome record directly (aged-record case only). */
async function writeOutcomeRecord(worker: string, outcomeAtMs: number): Promise<void> {
  await writeFile(
    join(tempDir, 'worker-fault-streaks.json'),
    JSON.stringify({ [worker]: { streak: 0, last_event: new Date(outcomeAtMs).toISOString(), last_outcome: { kind: 'quota-exhausted', at: new Date(outcomeAtMs).toISOString() } } }, null, 2),
    'utf8',
  );
}

/** A plain quota-exhausted classification and NOTHING else: no fault streak. */
async function seedQuotaExhausted(worker: string): Promise<void> {
  await recordRateLimit(worker, DEFAULT_COOLDOWN_MINUTES, '[quota-exhausted] test — exhausted', 'quota-exhausted');
}

/** Simulate the bot's poll-tick evictor: the cooldown entry is gone, the
 *  durable fault-streak memory is not. This is the incident's exact state —
 *  "the cooldown aged out, and the ladder re-probed a known-exhausted worker". */
async function ageOutCooldown(worker: string): Promise<void> {
  const path = join(tempDir, 'rate-limit-state.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  delete state[worker];
  await writeFile(path, JSON.stringify(state, null, 2), 'utf8');
  clearRateLimitCache();
}

describe('isWorkerQuotaExhaustedWithNoSuccess — the skip predicate (WP-16 §16b)', () => {
  it('SE1: a plain quota-exhausted classification with NO fault streak triggers it, also after cooldown eviction (F1)', async () => {
    await seedQuotaExhausted('skipworker');
    assert.equal(await getWorkerFaultStreak('skipworker'), 0, 'no fault streak was ever recorded');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), true, 'classification alone triggers');

    await ageOutCooldown('skipworker');
    assert.equal(await getWorkerCooldown('skipworker'), null, 'ledger entry evicted');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), true, 'memory outlives the cooldown entry');
  });

  it('SE2: usage-limit classifications and generic fault streaks never trigger it', async () => {
    await recordRateLimit('skipworker', DEFAULT_COOLDOWN_MINUTES, '[usage-limit-session] test', 'usage-limit-session');
    await recordWorkerFault('skipworker', '[worker-fault] Killed: test-fault');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), false);
    await recordWorkerFault('other', '[worker-fault] Killed: test-fault');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('other'), false, 'a bare generic fault streak is not evidence');
  });

  it('SE3: an outcome older than 24 h no longer counts', async () => {
    await writeOutcomeRecord('skipworker', Date.now() - WORKER_FAULT_STREAK_WINDOW_MS - 60_000);
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), false);
  });

  it('SE4: a targeted quota clear forgets it; an untargeted (evictor) clear does not', async () => {
    await seedQuotaExhausted('skipworker');
    assert.equal(await clearWorkerCooldown('skipworker'), true, 'evictor-style clear');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), true, 'an untargeted clear is not evidence the quota is back');

    await seedQuotaExhausted('skipworker');
    assert.equal(await clearWorkerCooldown('skipworker', { onlyClassification: 'quota-exhausted' }), true);
    assert.equal(await getWorkerCooldown('skipworker'), null);
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), false, 'targeted clear = quota resolved');
  });

  it('SE5: a success after the outcome un-skips, even through a later generic fault (F2)', async () => {
    await seedQuotaExhausted('skipworker');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), true);

    await clearWorkerFaultStreak('skipworker'); // the success hook (worker-exec)
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), false, 'success since the outcome');

    await recordWorkerFault('skipworker', '[worker-fault] Killed: test-fault');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), false,
      'a generic fault after the success must not resurrect the stale quota outcome');

    await seedQuotaExhausted('skipworker');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), true, 'a NEW quota outcome after the success skips again');
  });

  it('SE5b: a later non-quota classification supersedes the quota outcome', async () => {
    await seedQuotaExhausted('skipworker');
    await recordRateLimit('skipworker', DEFAULT_COOLDOWN_MINUTES, '[usage-limit-session] later', 'usage-limit-session');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), false);
  });

  it('SE8: a first-output-deadline kill triggers it until a success (18:57 follow-up)', async () => {
    await recordWorkerFault('skipworker', `[worker-fault] ${FIRST_OUTPUT_DEADLINE_OUTCOME_MARKER}: no stdout bytes 120000ms after spawn`);
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), true);
    await ageOutCooldown('skipworker');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), true, 'survives eviction');

    await clearWorkerFaultStreak('skipworker');
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), false, 'a later success un-skips it');
  });

  it('SE13 (R1): a first-output-deadline outcome 31 min old does NOT skip (default 30 min window)', async () => {
    // Seed a first-output-deadline outcome from 31 minutes ago
    const thirtyOneMinAgo = Date.now() - 31 * 60 * 1000;
    await writeFile(
      join(tempDir, 'worker-fault-streaks.json'),
      JSON.stringify({ skipworker: { streak: 0, last_event: new Date(thirtyOneMinAgo).toISOString(), last_outcome: { kind: 'first-output-deadline', at: new Date(thirtyOneMinAgo).toISOString() } } }, null, 2),
      'utf8',
    );
    clearRateLimitCache();
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), false, '31 min old first-output outcome must not skip');
  });

  it('SE14 (R1): a first-output-deadline outcome 29 min old DOES skip', async () => {
    const twentyNineMinAgo = Date.now() - 29 * 60 * 1000;
    await writeFile(
      join(tempDir, 'worker-fault-streaks.json'),
      JSON.stringify({ skipworker: { streak: 0, last_event: new Date(twentyNineMinAgo).toISOString(), last_outcome: { kind: 'first-output-deadline', at: new Date(twentyNineMinAgo).toISOString() } } }, null, 2),
      'utf8',
    );
    clearRateLimitCache();
    assert.equal(await isWorkerQuotaExhaustedWithNoSuccess('skipworker'), true, '29 min old first-output outcome must skip');
  });
});

describe('runWithFailover — the operator-turn skip is real (WP-16 §16b E2E)', () => {
  it('SE6: an operator turn skips the exhausted worker without probing it; the next candidate answers', async () => {
    await seedQuotaExhausted('A');
    await ageOutCooldown('A');

    const aWork = await writeWorkerStub('A');
    const aCheck = await writeCheckStub('A');
    const bWork = await writeWorkerStub('B');
    const bCheck = await writeCheckStub('B');
    await createTempConfig(tempDir, [
      workerRecord('A', 1, 'node', [aWork], `node "${aCheck}"`),
      workerRecord('B', 2, 'node', [bWork], `node "${bCheck}"`),
    ]);

    const switches: FailoverNotifyPayload[] = [];
    // No explicit admissionClass: the production derivation marks a topic
    // resource as an operator turn (dynamic-slots.admissionClassFor).
    const { result, worker } = await runWithFailover('unused', {
      timeout: 10,
      resource: 'topic-se6-operator-turn',
      onWorkerSwitch: async (p) => { switches.push(p); },
    });

    assert.equal(worker, 'B');
    assert.equal(result.success, true);
    const lines = await markerLines();
    assert.ok(!lines.includes('check:A'), `A must not be probed on an operator turn; marker=${JSON.stringify(lines)}`);
    assert.ok(!lines.includes('ran:A'), `A must not be spawned on an operator turn; marker=${JSON.stringify(lines)}`);
    assert.ok(lines.includes('check:B'), 'B was probed');
    assert.ok(lines.includes('ran:B'), 'B answered');
    assert.equal(switches.length, 1, 'one switch event for the skip');
    assert.match(String(switches[0].reasonText), /quota-exhausted with no success since — skipped on operator turn/);
  });

  it('SE7: a background turn still probes and uses the same worker', async () => {
    await seedQuotaExhausted('A');
    await ageOutCooldown('A');

    const aWork = await writeWorkerStub('A');
    const aCheck = await writeCheckStub('A');
    const bWork = await writeWorkerStub('B');
    const bCheck = await writeCheckStub('B');
    await createTempConfig(tempDir, [
      workerRecord('A', 1, 'node', [aWork], `node "${aCheck}"`),
      workerRecord('B', 2, 'node', [bWork], `node "${bCheck}"`),
    ]);

    const switches: FailoverNotifyPayload[] = [];
    // `skill-`/plain resources derive to background: probing is allowed.
    const { result, worker } = await runWithFailover('unused', {
      timeout: 10,
      resource: 'skill-se7-background',
      onWorkerSwitch: async (p) => { switches.push(p); },
    });

    assert.equal(worker, 'A', 'the background turn probed and used the exhausted worker');
    assert.equal(result.success, true);
    const lines = await markerLines();
    assert.ok(lines.includes('check:A'), `A was probed; marker=${JSON.stringify(lines)}`);
    assert.ok(lines.includes('ran:A'), 'A ran');
    assert.ok(!lines.includes('ran:B'), 'no failover happened');
    assert.equal(switches.length, 0, 'no switch event on a clean background probe');
  });

  it('SE10: an operator turn does NOT skip a worker that succeeded after its quota outcome', async () => {
    await seedQuotaExhausted('A');
    await ageOutCooldown('A');
    await clearWorkerFaultStreak('A'); // a success since the outcome

    const aWork = await writeWorkerStub('A');
    const aCheck = await writeCheckStub('A');
    const bWork = await writeWorkerStub('B');
    const bCheck = await writeCheckStub('B');
    await createTempConfig(tempDir, [
      workerRecord('A', 1, 'node', [aWork], `node "${aCheck}"`),
      workerRecord('B', 2, 'node', [bWork], `node "${bCheck}"`),
    ]);
    const { worker } = await runWithFailover('unused', { timeout: 10, resource: 'topic-se10-operator-turn' });
    assert.equal(worker, 'A');
    assert.ok((await markerLines()).includes('ran:A'));
  });

  it('SE11 (F5): a throwing predicate fails open (worker probed and used) and logs a warning', async () => {
    await seedQuotaExhausted('A');
    await ageOutCooldown('A');
    const aWork = await writeWorkerStub('A');
    const aCheck = await writeCheckStub('A');
    await createTempConfig(tempDir, [workerRecord('A', 1, 'node', [aWork], `node "${aCheck}"`)]);

    // The CommonJS build calls through the exports object, so patching it
    // reaches runWithFailover's real call site.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rl = require('../src/rate-limits.js') as Record<string, unknown>;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const lg = require('../src/lib/log.js') as { logger: { warn: (...a: unknown[]) => unknown } };
    const origPred = rl.isWorkerQuotaExhaustedWithNoSuccess;
    const origWarn = lg.logger.warn;
    const warnings: string[] = [];
    rl.isWorkerQuotaExhaustedWithNoSuccess = async () => { throw new Error('rate-limit lock timeout (simulated)'); };
    lg.logger.warn = (...a: unknown[]) => { warnings.push(String(a[1])); return origWarn.apply(lg.logger, a); };
    try {
      const { result, worker } = await runWithFailover('unused', { timeout: 10, resource: 'topic-se11-operator-turn' });
      assert.equal(worker, 'A', 'no skip when the predicate throws');
      assert.equal(result.success, true);
    } finally {
      rl.isWorkerQuotaExhaustedWithNoSuccess = origPred;
      lg.logger.warn = origWarn;
    }
    assert.ok(warnings.some(w => /isWorkerQuotaExhaustedWithNoSuccess|quota-exhausted check/.test(w) && /simulated/.test(w)), `warning logged; got ${JSON.stringify(warnings)}`);
  });

  it('SE12 (F6): the next-candidate probe scan with the banned filter exists once in workers.ts', async () => {
    const src = await readFile(join(__dirname, '..', '..', 'src', 'workers.ts'), 'utf8');
    const copies = (src.replace(/\r\n/g, '\n').match(/banned\.has\(w\.name\)\) continue;\n\s*if \(!\(await isWorkerCoolingDown\(w\.name\)\)/g) ?? []).length;
    assert.equal(copies, 1, `expected ONE banned-filtered probe scan, found ${copies}`);
  });
});
