/**
 * async-escalation-router tests (async-work-visibility WP-4, SPEC §5).
 *
 * The centrepiece is the SPEC's can-fail proof (§6 WP-4), restated for the
 * 2026-11-17 contract (no inbox cards, ever): run the job against a fixture
 * with ONE escalated row and assert exactly one ATTENTION-STORE record; run
 * again with the same row and assert zero new records (dedup); age the dedup
 * entry to 25 h and assert the record is written again (re-escalation). A
 * router that always fires and a router that never fires both fail that
 * sequence — which is the point.
 *
 * Everything is injected: the registry read, the dedup path and the clock.
 * The 2026-11-17 discipline: assert the STORE write. There is no delivery
 * seam to fake — the module imports no delivery door at all (the RED case
 * pins that structurally against the compiled router).
 *
 * No real lane, no real card, no real store outside the temp PA_HOME.
 */

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  asyncEscalationRouterJob,
  runAsyncEscalationRouter,
  defaultReadLiveAsyncWork,
  selectEscalations,
  escalationVerdict,
  dedupKeyFor,
  isSuppressed,
  escalationRefId,
  buildEscalationDelivery,
  readInfraAlerts,
  pruneInfraAlerts,
  writeInfraAlerts,
  INFRA_ALERTS_CAP,
  ORIGIN_TASK_RE,
  JOB_EVERY_MS,
  type AsyncWorkRowLike,
  type EscalationCandidate,
  type InfraAlertRecord,
} from '../src/lib/maintenance/jobs/async-escalation-router.js';
import {
  readEscalationDedup,
  pruneEscalationDedup,
  writeEscalationDedup,
  escalationStatePath,
  ESCALATION_DEDUP_RETENTION_MS,
} from '../src/lib/maintenance/jobs/async-escalation-router-state.js';
import {
  appendLaneAdoption,
  readLaneAdoptions,
} from '../src/lib/maintenance/jobs/lane-adoption-state.js';
import {
  ADOPTION_INBOX_CONVERSATION,
  adoptionRefId,
  isNewRunForAdoption,
  isUnboundRunRow,
  selectUnboundRuns,
} from '../src/lib/maintenance/jobs/async-escalation-router.js';
import { findJob } from '../src/lib/maintenance/registry.js';

let tempDir: string;
let statePath: string;
let alertsPath: string;
let adoptPath: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  statePath = join(tempDir, 'async-escalation-router-state.json');
  alertsPath = join(tempDir, 'infra-alerts.json');
  adoptPath = join(tempDir, 'lane-adoption.jsonl');
});

afterEach(async () => {
  await cleanup(tempDir);
});

const NOW = Date.parse('2026-10-28T18:00:00.000Z');
const HOUR_MS = 3_600_000;
const LANE = '01-lane-filelock';
const BRIEF = '14-transcription-resilience';
const TASK = 'vi-abcdef123456';
const KEY = `${LANE}:${BRIEF}`;

/** One registry row (§1.3's shape), escalated by default. */
function row(over: Partial<AsyncWorkRowLike> = {}): AsyncWorkRowLike {
  return {
    laneId: LANE,
    taskId: TASK,
    brief: BRIEF,
    state: 'failed',
    startedAt: '2026-10-28T17:47:05.123Z',
    lastTransitionAt: '2026-10-28T17:55:00.000Z',
    pid: 12345,
    live: true,
    ...over,
  };
}

function runWith(rows: AsyncWorkRowLike[], now = NOW) {
  return runAsyncEscalationRouter(now, {
    readLiveAsyncWork: async () => rows,
    statePath: () => statePath,
    alertsPath: () => alertsPath,
  });
}

/** The WP-I pass: same seams as `runWith` plus the adoption store. */
function runWithAll(rows: AsyncWorkRowLike[], now = NOW) {
  return runAsyncEscalationRouter(now, {
    readLiveAsyncWork: async () => rows,
    statePath: () => statePath,
    alertsPath: () => alertsPath,
    adoptPath: () => adoptPath,
  });
}

// ---------------------------------------------------------------------------
// The SPEC's can-fail proof (§6 WP-4)
// ---------------------------------------------------------------------------

describe('async-escalation-router — can-fail proof', () => {
  it('routes once, suppresses the repeat, and re-routes past the 24 h window — always as an attention row', async () => {
    const rows = [row({ note: `failed:escalate:${TASK}:${BRIEF}` })];

    // (1) first pass — exactly one routed escalation, as an attention row.
    const r1 = await runWith(rows);
    assert.deepEqual(r1.detail?.attentionDelivered, [KEY], 'first pass routes exactly once');
    assert.equal(r1.touched, 1, 'touched counts the routed escalation');
    const alerts1 = readInfraAlerts(alertsPath);
    assert.equal(alerts1[KEY].taskId, TASK, 'the task/conversation pointer rides the record');
    assert.match(alerts1[KEY].subject, new RegExp(LANE));
    assert.match(alerts1[KEY].body, /Fall back to the global waterfall/);

    // The attempt is PERSISTED, not just held in memory.
    const persisted = readEscalationDedup(statePath);
    assert.ok(persisted.entries[KEY], `the state file must carry ${KEY}`);
    assert.ok(Number.isFinite(Date.parse(persisted.entries[KEY])), 'the entry is an ISO instant');

    // (2) the same row one minute later — the dedup suppresses it.
    const r2 = await runWith(rows, NOW + 60_000);
    assert.deepEqual(r2.detail?.attentionDelivered, [], 'second pass must not route again');
    assert.equal(r2.touched, 0);
    assert.deepEqual(r2.detail?.suppressed, [KEY]);

    // (3) the entry ages past the window — the escalation routes again.
    const store = readEscalationDedup(statePath);
    store.entries[KEY] = new Date(NOW - 25 * HOUR_MS).toISOString();
    writeEscalationDedup(statePath, store.entries);

    const r3 = await runWith(rows, NOW + 120_000);
    assert.deepEqual(r3.detail?.attentionDelivered, [KEY], 'a 25 h-old dedup entry must not suppress');
    assert.equal(r3.touched, 1);
    assert.deepEqual(r3.detail?.pruned, [KEY], 'the stale entry is pruned, not merely ignored');

    // The freshly routed entry replaced the stale one.
    const after = readEscalationDedup(statePath);
    assert.ok(Date.parse(after.entries[KEY]) > NOW, 'the entry is re-stamped with the new attempt');
  });
});

// ---------------------------------------------------------------------------
// Row selection (§5.2 step 2, §1.4)
// ---------------------------------------------------------------------------

describe('async-escalation-router — what counts as an escalation', () => {
  it('routes a failed row with the escalate sub-token and skips the halt sub-token', () => {
    const escalated = selectEscalations([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    assert.equal(escalated.length, 1);
    assert.equal(escalated[0].state, 'failed');

    const halted = selectEscalations([row({ note: `failed:halt:${TASK}:${BRIEF}` })]);
    assert.deepEqual(halted, [], 'a HALT is a FAIL verdict the operator reviews, never an escalation');
  });

  it('routes a failed row with no sub-token (the §2.2 writer grammar) rather than going inert', () => {
    // §2.1's async_emit produces `failed:<taskId>:<brief>`; §5.2's filter
    // ("note contains ESCALATE") would match nothing at all. Fail-open.
    assert.equal(escalationVerdict({ note: `failed:${TASK}:${BRIEF}` }), 'unknown');
    assert.equal(escalationVerdict({}), 'unknown');
    const selected = selectEscalations([row({ note: `failed:${TASK}:${BRIEF}` })]);
    assert.equal(selected.length, 1, 'an un-discriminated failed row is still routed');
  });

  it('never reads a brief NAME as a halt sub-token', () => {
    // A brief called `halt-on-error-…` sits exactly where a substring scan
    // would look for the sub-token; suppressing it would silently swallow a
    // real escalation, so HALT is only ever an exact colon-delimited token.
    const c = row({ brief: 'halt-on-error-brief', note: `failed:${TASK}:halt-on-error-brief` });
    assert.equal(escalationVerdict(c), 'unknown');
    assert.equal(selectEscalations([c]).length, 1, 'the brief name must not suppress the escalation');

    assert.equal(escalationVerdict({ note: 'failed:halt' }), 'halt');
    assert.equal(escalationVerdict({ note: 'halt' }), 'halt');
    assert.equal(escalationVerdict({ note: `failed:escalate:${TASK}:${BRIEF}` }), 'escalate');
    assert.equal(escalationVerdict({ note: `failed:${TASK}:escalate-now` }), 'escalate');
  });

  it('routes the lane-terminal escalated row — the copy that survives the run', () => {
    const selected = selectEscalations([
      row({ state: 'escalated', brief: null, taskId: null, note: 'escalated' }),
    ]);
    assert.equal(selected.length, 1);
    assert.equal(selected[0].state, 'escalated');
    assert.equal(dedupKeyFor(selected[0]), LANE, 'the lane-terminal row is keyed on the lane alone');
  });

  it('never routes a non-escalation state', () => {
    for (const state of ['started', 'running', 'blocked', 'done'] as const) {
      assert.deepEqual(selectEscalations([row({ state })]), [], `${state} must not route`);
    }
  });

  it('keys a failed row on lane + brief', () => {
    const c: EscalationCandidate = {
      laneId: LANE,
      brief: BRIEF,
      taskId: TASK,
      state: 'failed',
      lastTransitionAt: '2026-10-28T17:55:00.000Z',
      live: true,
    };
    assert.equal(dedupKeyFor(c), KEY);
  });
});

// ---------------------------------------------------------------------------
// Dedup across the two copies of one escalation (§5.4 + the aggregation rule)
// ---------------------------------------------------------------------------

describe('async-escalation-router — one attention row per escalation', () => {
  it('a per-brief routing suppresses the lane-terminal row that follows it', async () => {
    await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    assert.ok(readInfraAlerts(alertsPath)[KEY], 'the per-brief escalation is recorded');

    const r2 = await runWith(
      [row({ state: 'escalated', brief: null, taskId: null, note: 'escalated' })],
      NOW + 60_000,
    );
    assert.deepEqual(r2.detail?.attentionDelivered, [], 'the lane-terminal copy must not open a second row');
    assert.deepEqual(r2.detail?.suppressed, [LANE]);
    assert.equal(Object.keys(readInfraAlerts(alertsPath)).length, 1, 'still exactly one row');
  });

  it('a lane-terminal attention row still suppresses a later per-brief row for the same lane', async () => {
    const r1 = await runWith(
      [row({ state: 'escalated', brief: null, taskId: null, note: 'escalated' })],
    );
    assert.deepEqual(r1.detail?.attentionDelivered, [LANE]);

    const r2 = await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })], NOW + 60_000);
    assert.deepEqual(r2.detail?.attentionDelivered, [], 'the lane-level entry covers the whole lane');
    assert.deepEqual(r2.detail?.suppressed, [KEY]);
  });

  it('still routes a DIFFERENT brief of the same lane inside the window', async () => {
    await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    assert.ok(readInfraAlerts(alertsPath)[KEY]);

    const r2 = await runWith(
      [row({ brief: '15-other-brief', note: `failed:escalate:${TASK}:15-other-brief` })],
      NOW + 60_000,
    );
    assert.deepEqual(
      r2.detail?.attentionDelivered,
      [`${LANE}:15-other-brief`],
      'a second escalated brief is its own escalation',
    );
    assert.equal(r2.touched, 1);
  });
});

// ---------------------------------------------------------------------------
// The escalation record (§5.2 step 4): the alert's text and pointers
// ---------------------------------------------------------------------------

describe('async-escalation-router — the escalation record', () => {
  it('a malformed task id still routes — the raw id rides as the investigate pointer', async () => {
    const r = await runWith(
      [row({ taskId: 'not-a-task-id', note: 'failed:escalate:not-a-task-id:14-transcription-resilience' })],
    );
    assert.deepEqual(r.detail?.attentionDelivered, [KEY]);
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(alerts[KEY].taskId, 'not-a-task-id', 'the raw id rides as the investigate pointer');
    assert.ok(ORIGIN_TASK_RE.test(TASK));
    assert.equal(ORIGIN_TASK_RE.test('not-a-task-id'), false);
  });

  it('mints a conforming, deterministic ref per escalation', () => {
    const c = selectEscalations([row({})])[0];
    const refId = escalationRefId(c);
    assert.match(refId, /^s-[0-9a-f]{12}$/);
    assert.equal(escalationRefId(c), refId, 'the same escalation keeps one ref');
    const other = escalationRefId({ ...c, brief: 'other-brief' });
    assert.notEqual(other, refId, 'a different escalation gets a different ref');
  });

  it('labels a lane-terminal escalation without inventing a brief name', () => {
    const c = selectEscalations([row({ state: 'escalated', brief: null, taskId: null, note: 'escalated' })])[0];
    const input = buildEscalationDelivery(c);
    assert.match(input.subject, /\(lane finished with an escalation\)/);
    assert.match(input.body, /Task: none/);
  });

  it('does not call a brief-less failed row a finished lane', () => {
    const c = selectEscalations([row({ brief: null, note: `failed:${TASK}` })])[0];
    assert.equal(c.state, 'failed');
    assert.match(buildEscalationDelivery(c).subject, /\(brief not recorded\)/);
  });
});

// ---------------------------------------------------------------------------
// No-junk-threads (2026-10-29) + the 2026-11-17 directive: escalations never
// mint new threads — bound or unbound, every candidate is an attention row
// ---------------------------------------------------------------------------

describe('async-escalation-router — no-junk-threads (can-fail proofs)', () => {
  it('proof 1a: an alert with NO conversation binding → an Attention row appears, carrying the record', async () => {
    const r = await runWith([row({ taskId: null, note: `failed:escalate::${BRIEF}` })]);
    assert.deepEqual(r.detail?.attentionDelivered, [KEY]);
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(Object.keys(alerts).length, 1, 'exactly one attention row');
    const record = alerts[KEY];
    assert.ok(record, 'the row is keyed by the dedup key');
    assert.match(record.subject, new RegExp(BRIEF));
    assert.match(record.body, /Fall back to the global waterfall/,
      'the same plain-language text the thread would have carried');
    assert.match(record.refId, /^s-[0-9a-f]{12}$/, 'the ref pointer is present');
    assert.equal(record.taskId, null, 'the unbound alert carries no task id');
    // The routing is persisted through the attention path too.
    const persisted = readEscalationDedup(statePath);
    assert.ok(persisted.entries[KEY], 'the dedup entry rides the attention path as well');
  });

  it('proof 1b — RED (2026-11-17): a conversation-bound escalation NEVER mints an inbox card — attention entry only, no conversation write anywhere', async () => {
    const r = await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    // The attention entry EXISTS, with the full record (subject/body as
    // built, taskId recorded, refId set).
    const alerts = readInfraAlerts(alertsPath);
    const record = alerts[KEY];
    assert.ok(record, 'the bound escalation lands on the System attention feed');
    assert.equal(record.taskId, TASK, 'the task/conversation pointer rides the record');
    assert.match(record.refId, /^s-[0-9a-f]{12}$/);
    assert.match(record.subject, new RegExp(`${LANE} escalated: ${BRIEF}`));
    assert.match(record.body, /Fall back to the global waterfall/);
    assert.match(record.body, new RegExp(`Task: ${TASK}`));
    assert.deepEqual(r.detail?.attentionDelivered, [KEY]);
    assert.equal(r.touched, 1);
    // NO card/conversation write anywhere in the fake ledger: the delivery
    // seam is gone from the module — the compiled router references no
    // delivery door at all. (Pre-2026-11-17 this assertion and the
    // attention-entry assertion above both FAILED: the bound arm called
    // deliverOperatorOutput instead of writing the store.)
    const compiled = readFileSync(
      join(__dirname, '..', 'src', 'lib', 'maintenance', 'jobs', 'async-escalation-router.js'),
      'utf8',
    );
    // The SEAM, not the word: the header documents the retired door by name,
    // so a bare /deliverOperatorOutput/ scan would fail on a comment. What
    // must not survive is an import of the door or a call through it.
    assert.ok(
      !/deliverOperatorOutput\s*\(/.test(compiled),
      'the compiled router never calls the delivery door',
    );
    assert.ok(
      !/require\(["'][^"']*operator-output/.test(compiled),
      'the compiled router does not even import the delivery door',
    );
  });

  it('proof 2: two identical alerts in 24 h → still exactly one row (the dedup holds through the attention path)', async () => {
    const rows = [row({ taskId: null, note: `failed:escalate::${BRIEF}` })];
    const r1 = await runWith(rows);
    assert.deepEqual(r1.detail?.attentionDelivered, [KEY]);
    const r2 = await runWith(rows, NOW + 60_000);
    assert.equal(r2.touched, 0);
    assert.deepEqual(r2.detail?.suppressed, [KEY]);
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(Object.keys(alerts).length, 1, 'still exactly one row');
    const at1 = alerts[KEY].at;
    await runWith(rows, NOW + 120_000);
    assert.equal(readInfraAlerts(alertsPath)[KEY].at, at1, 'a suppressed pass rewrites nothing');
  });

  it('re-escalation past the window refreshes the SAME row (never a duplicate)', async () => {
    const rows = [row({ taskId: null, note: `failed:escalate::${BRIEF}` })];
    await runWith(rows);
    const dedup = readEscalationDedup(statePath);
    dedup.entries[KEY] = new Date(NOW - 25 * HOUR_MS).toISOString();
    writeEscalationDedup(statePath, dedup.entries);
    const stale: InfraAlertRecord = {
      ...readInfraAlerts(alertsPath)[KEY],
      at: new Date(NOW - 25 * HOUR_MS).toISOString(),
    };
    writeInfraAlerts(alertsPath, { [KEY]: stale });
    const r = await runWith(rows, NOW + 120_000);
    assert.deepEqual(r.detail?.attentionDelivered, [KEY]);
    const after = readInfraAlerts(alertsPath);
    assert.equal(Object.keys(after).length, 1, 'the row is refreshed, never duplicated');
    assert.ok(Date.parse(after[KEY].at) > NOW, 'the refresh re-stamps the row');
  });

  it('a bound escalation and an unbound one route independently in one pass', async () => {
    const r = await runWith([
      row({ note: `failed:escalate:${TASK}:${BRIEF}` }),
      row({ laneId: 'lane-b', brief: 'brief-b', taskId: null, note: 'failed:escalate::brief-b' }),
    ]);
    assert.deepEqual(
      r.detail?.attentionDelivered,
      [KEY, 'lane-b:brief-b'],
      'both are attention rows — the binding changes only the record taskId',
    );
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(Object.keys(alerts).length, 2);
    assert.equal(alerts[KEY].taskId, TASK);
    assert.equal(alerts['lane-b:brief-b'].taskId, null);
  });
});

// ---------------------------------------------------------------------------
// The infra-alerts store (no-junk-threads)
// ---------------------------------------------------------------------------

describe('async-escalation-router — the infra-alerts store', () => {
  it('a missing or corrupt file reads as empty, never throws', () => {
    assert.deepEqual(readInfraAlerts(join(tempDir, 'nope.json')), {});
    const corruptPath = join(tempDir, 'corrupt-alerts.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.deepEqual(readInfraAlerts(corruptPath), {});
    writeFileSync(corruptPath, '["nope"]', 'utf8');
    assert.deepEqual(readInfraAlerts(corruptPath), {}, 'an array where an object belongs reads as nothing');
  });

  it('malformed records are dropped, never guessed', () => {
    const path = join(tempDir, 'partial-alerts.json');
    writeFileSync(path, JSON.stringify({
      [KEY]: { subject: 'S', body: 'B', at: new Date(NOW).toISOString(), refId: 's-abc123def456', taskId: null },
      bad: { subject: 'no body', at: new Date(NOW).toISOString() },
      worse: { subject: 'S', body: 'B', at: 'not-a-date' },
    }), 'utf8');
    const alerts = readInfraAlerts(path);
    assert.deepEqual(Object.keys(alerts), [KEY], 'only the well-formed record survives');
    assert.equal(alerts[KEY].refId, 's-abc123def456');
    assert.equal(alerts[KEY].taskId, null);
  });

  it('prune drops entries past the window and caps at INFRA_ALERTS_CAP keeping the newest', () => {
    const fresh = { key: 'fresh', subject: 'S', body: 'B', refId: 'r', laneId: 'l', brief: 'b', taskId: null, at: new Date(NOW - HOUR_MS).toISOString() };
    const stale = { key: 'stale', subject: 'S', body: 'B', refId: 'r', laneId: 'l', brief: 'b', taskId: null, at: new Date(NOW - 25 * HOUR_MS).toISOString() };
    const pruned = pruneInfraAlerts({ fresh, stale }, NOW);
    assert.deepEqual(Object.keys(pruned.entries), ['fresh']);
    assert.deepEqual(pruned.pruned, ['stale']);

    const many: Record<string, InfraAlertRecord> = {};
    for (let i = 0; i < INFRA_ALERTS_CAP + 5; i++) {
      many['k' + i] = { ...fresh, key: 'k' + i, at: new Date(NOW - i * 60_000).toISOString() };
    }
    const capped = pruneInfraAlerts(many, NOW);
    assert.equal(Object.keys(capped.entries).length, INFRA_ALERTS_CAP, 'the cap holds');
    assert.ok(!capped.entries['k' + INFRA_ALERTS_CAP], 'the OLDEST rows overflow first');
    assert.ok(capped.entries['k0'], 'the newest rows survive');
  });

  it('writes atomically with a trailing newline and no tmp residue', () => {
    writeInfraAlerts(alertsPath, {
      [KEY]: { key: KEY, subject: 'S', body: 'B', refId: 'r', laneId: LANE, brief: BRIEF, taskId: null, at: new Date(NOW).toISOString() },
    });
    assert.ok(existsSync(alertsPath));
    const text = readFileSync(alertsPath, 'utf8');
    assert.match(text, /\n$/, 'a trailing newline (the repo state-file idiom)');
    assert.deepEqual(JSON.parse(text)[KEY].key, KEY);
    assert.equal(existsSync(`${alertsPath}.tmp`), false, 'the unique tmp is renamed, never left behind');
  });
});

// ---------------------------------------------------------------------------
// The dedup store (SPEC §5.4)
// ---------------------------------------------------------------------------

describe('async-escalation-router — the dedup store', () => {
  it('resolves to ~/.pa/async-escalation-router-state.json', () => {
    assert.equal(escalationStatePath(), join(tempDir, 'async-escalation-router-state.json'));
  });

  it('reads a missing file as empty and a corrupt file as empty + corrupt', () => {
    const missing = readEscalationDedup(join(tempDir, 'nope.json'));
    assert.deepEqual(missing, { entries: {}, corrupt: false });

    const corruptPath = join(tempDir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.deepEqual(readEscalationDedup(corruptPath), { entries: {}, corrupt: true });

    const arrayPath = join(tempDir, 'array.json');
    writeFileSync(arrayPath, '["nope"]', 'utf8');
    assert.equal(readEscalationDedup(arrayPath).corrupt, true);
  });

  it('drops an entry whose timestamp is unparseable instead of suppressing forever', () => {
    const path = join(tempDir, 'garbage-values.json');
    writeFileSync(path, JSON.stringify({ [KEY]: 'not-a-date', 'lane-2:brief': '2026-10-28T17:00:00.000Z' }), 'utf8');
    const read = readEscalationDedup(path);
    assert.equal(read.entries[KEY], undefined);
    assert.ok(read.entries['lane-2:brief']);
  });

  it('rewrites a corrupt store rather than trusting it, and still routes', async () => {
    writeFileSync(statePath, '{not json at all', 'utf8');
    const r = await runWith([row({ note: `failed:escalate:${TASK}:${BRIEF}` })]);
    assert.deepEqual(r.detail?.attentionDelivered, [KEY], 'a corrupt dedup store must never suppress a routing');
    assert.equal(r.detail?.corruptState, true);
    assert.equal(r.detail?.stateWritten, true);
    assert.ok(readEscalationDedup(statePath).entries[KEY], 'the store is rewritten with the new attempt');
  });

  it('prunes past the window and keeps the rest', () => {
    const fresh = new Date(NOW - HOUR_MS).toISOString();
    const stale = new Date(NOW - 25 * HOUR_MS).toISOString();
    const out = pruneEscalationDedup({ fresh: fresh, stale: stale }, NOW, ESCALATION_DEDUP_RETENTION_MS);
    assert.deepEqual(Object.keys(out.entries), ['fresh']);
    assert.deepEqual(out.pruned, ['stale']);
  });

  it('writes atomically and leaves no tmp file behind', () => {
    writeEscalationDedup(statePath, { [KEY]: new Date(NOW).toISOString() });
    assert.ok(existsSync(statePath));
    const text = readFileSync(statePath, 'utf8');
    assert.match(text, /\n$/, 'a trailing newline (the repo state-file idiom)');
    assert.deepEqual(Object.keys(JSON.parse(text)), [KEY]);
    assert.equal(existsSync(`${statePath}.tmp`), false);
  });

  it('suppression is keyed exactly as the router records', () => {
    const c = selectEscalations([row({})])[0];
    assert.equal(isSuppressed({}, c), false);
    assert.equal(isSuppressed({ [KEY]: new Date(NOW).toISOString() }, c), true);
    assert.equal(isSuppressed({ [LANE]: new Date(NOW).toISOString() }, c), true);
    const laneTerminal = selectEscalations([row({ state: 'escalated', brief: null, note: 'escalated' })])[0];
    assert.equal(isSuppressed({ [KEY]: new Date(NOW).toISOString() }, laneTerminal), true);
    assert.equal(isSuppressed({ other: new Date(NOW).toISOString() }, laneTerminal), false);
  });
});

// ---------------------------------------------------------------------------
// Failure paths — the job never takes the maintenance pass down with it
// ---------------------------------------------------------------------------

describe('async-escalation-router — failure paths', () => {
  it('survives a throwing registry read', async () => {
    const r = await runAsyncEscalationRouter(NOW, {
      readLiveAsyncWork: async () => {
        throw new Error('observations unreadable');
      },
      statePath: () => statePath,
    });
    assert.equal(r.touched, 0);
    assert.equal(r.detail?.error, 'registry-unreadable');
  });

  it('is inert — not fatal — while the WP-1 registry reader is absent from the build', async () => {
    // Exercises the REAL default seam: observations.js is present but
    // `readLiveAsyncWork` has not landed yet, so the job must read zero rows
    // and record nothing rather than throw into the maintenance runner.
    assert.deepEqual(await defaultReadLiveAsyncWork(NOW), []);
    const r = await runAsyncEscalationRouter(NOW, { statePath: () => statePath });
    assert.equal(r.touched, 0);
    assert.equal(r.detail?.lanes, 0);
  });

  it('routes nothing when the registry is empty', async () => {
    const r = await runWith([]);
    assert.equal(r.touched, 0);
    assert.equal(r.detail?.candidates, 0);
    assert.equal(existsSync(statePath), false, 'a quiet pass writes no state file');
    assert.equal(existsSync(alertsPath), false, 'a quiet pass writes no attention store');
  });
});

// ---------------------------------------------------------------------------
// The declared job (SPEC §5.4)
// ---------------------------------------------------------------------------

describe('async-escalation-router — the declared job', () => {
  it('is registered for host pa at a 1-minute cadence, non-destructive, no targets', () => {
    const job = findJob('async-escalation-router');
    assert.ok(job, 'async-escalation-router must be registered');
    assert.equal(job, asyncEscalationRouterJob);
    assert.equal(job!.host, 'pa');
    assert.equal(job!.everyMs, JOB_EVERY_MS);
    assert.equal(job!.everyMs, 60_000, '§5.2: the escalation must be timely');
    assert.equal(job!.destructive, false);
    assert.equal(job!.shedWhenDegraded, true);
    assert.deepEqual(job!.targets, [], 'own-state writes are not retention (the non-destructive convention)');
    assert.equal(job!.runWhen, undefined, "§5.2 run_when: always — ungated");
  });

  it('run() is the thin wrapper over the real pass, driven by ctx.now', async () => {
    // The wrapper takes no deps (the convention for every declared job here),
    // so this exercises the REAL seams: with no WP-1 reader in this build it
    // must return a well-formed quiet result, never throw into the runner.
    const r = await asyncEscalationRouterJob.run({ now: NOW, everyMs: JOB_EVERY_MS });
    assert.equal(r.touched, 0);
    assert.equal(r.detail?.lanes, 0);
    assert.equal(r.detail?.candidates, 0);
  });
});

// ---------------------------------------------------------------------------
// WP-I (2026-11-05; silent bookkeeper since 2026-11-11): unbound-run
// bookkeeping. A running/started row whose note carries NO tt-/vi- id is
// UNBOUND — a background run with no conversation to report into. It is
// recorded ONCE per run in the adoption store (dedup keyed laneId + started
// token) with an EMPTY task id. The store still supersedes stale card-era
// turn bindings (lane.sh/lane-v2.sh's `adopted_task_id` can never route a
// relaunched run's progress into a dead pre-fix turn); since 2026-11-17 an
// adopted run's terminal outcome carries the adopted turn as the ATTENTION
// RECORD's taskId trace pointer — never a delivery.
// ---------------------------------------------------------------------------

const TS1 = '2026-11-05T10:00:00.000Z';
const TS2 = '2026-11-05T11:00:00.000Z';
const ADOPT_LANE = 'bare-lane';

/** An unbound registry row: running, no task id anywhere in the note. */
function bareRow(over: Partial<AsyncWorkRowLike> = {}): AsyncWorkRowLike {
  return {
    laneId: ADOPT_LANE,
    taskId: null,
    brief: '09-brief.md',
    state: 'running',
    startedAt: TS1,
    lastTransitionAt: TS1,
    pid: 12345,
    live: true,
    note: 'running::09-brief.md',
    lastStartedAt: TS1,
    ...over,
  };
}

describe('async-escalation-router — WP-I unbound-run adoption', () => {
  it('records an unbound running run exactly once, minting nothing', async () => {
    const r1 = await runWithAll([bareRow()]);

    assert.equal(existsSync(alertsPath), false, 'a running unbound run mints no attention row either');
    const entry = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    assert.ok(entry, 'the adoption store records the run');
    assert.equal(entry.taskId, '', 'bookkeeping only — no minted turn');
    assert.equal(entry.conversation, ADOPTION_INBOX_CONVERSATION, 'bookkeeping conversation field only');
    assert.equal(entry.startedAt, TS1, 'the run identity witness');
    assert.deepEqual(r1.detail?.adopted, [ADOPT_LANE]);

    // Second pass, same run: still silent, the store unchanged (the dedup holds).
    const before = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    const r2 = await runWithAll([bareRow()]);
    assert.equal(r2.detail?.adopted, undefined);
    assert.deepEqual(readLaneAdoptions(adoptPath).get(ADOPT_LANE), before, 'no new store line for the same run');
  });

  it('a task-bound row never surfaces (vi- and tt- bindings both count as bound)', async () => {
    const rows = [
      bareRow({ note: 'running:vi-abcdef123456:09-brief.md', taskId: 'vi-abcdef123456' }),
      bareRow({ laneId: 'tt-lane', note: 'running:tt-d30372c4cc4b:WP-1.md', lastStartedAt: TS1 }),
      bareRow({ laneId: 'done-lane', state: 'done', note: 'done::09-brief.md', lastStartedAt: TS1 }),
      bareRow({ laneId: 'blocked-lane', state: 'blocked', note: 'blocked::09-brief.md', lastStartedAt: TS1 }),
    ];
    const r = await runWithAll(rows);
    assert.equal(r.detail?.adopted, undefined);
    assert.equal(existsSync(adoptPath), false, 'a quiet adoption pass writes no store');
  });

  it('a crashed-then-relaunched unbound run records once per NEW run (newer started token)', async () => {
    await runWithAll([bareRow()]);

    // Relaunch: same lane dir, a newer started token. `startedAt` (the registry
    // row's oldest-record field) moves too, but the adoption reads the newest
    // STARTED token.
    const relaunched = bareRow({
      startedAt: TS2,
      lastTransitionAt: TS2,
      lastStartedAt: TS2,
      pid: 999,
    });
    await runWithAll([relaunched]);
    const entry = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    assert.ok(entry, 'the relaunched run re-records');
    assert.equal(entry.startedAt, TS2, 'latest line wins — the new run is the recorded one');
    assert.equal(entry.taskId, '');

    // Same run again (pass 3): deduped.
    const before = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    await runWithAll([relaunched]);
    assert.deepEqual(readLaneAdoptions(adoptPath).get(ADOPT_LANE), before, 'the relaunched run dedups on the next pass');
  });

  it('the terminal outcome of an adopted run carries the adopted turn as its attention-record pointer', async () => {
    appendLaneAdoption(adoptPath, {
      laneId: ADOPT_LANE,
      taskId: 'vi-abcdef123456',
      conversation: '0_0',
      startedAt: TS1,
      adoptedAt: new Date(NOW - HOUR_MS).toISOString(),
      refId: 's-000000000001',
    });
    // The escalation candidate itself carries no task id (an unbound lane's
    // failed note), but the adoption store names its turn.
    const rows = [
      bareRow({ state: 'failed', note: 'failed:escalate::09-brief.md', lastTransitionAt: TS2 }),
    ];
    const r = await runWithAll(rows);
    assert.deepEqual(r.detail?.attentionDelivered, [`${ADOPT_LANE}:09-brief.md`], 'the escalation is recorded once');
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(
      alerts[`${ADOPT_LANE}:09-brief.md`].taskId,
      'vi-abcdef123456',
      'the record points at the ADOPTED conversation',
    );
    assert.equal(r.touched, 1);
    assert.equal(r.detail?.adopted, undefined, 'a failed row is not an unbound-surface candidate');
  });

  it('a stale adoption never overrides a candidate that carries its OWN binding', async () => {
    appendLaneAdoption(adoptPath, {
      laneId: ADOPT_LANE,
      taskId: 'vi-000000adopt0',
      conversation: '0_0',
      startedAt: TS1,
      adoptedAt: new Date(NOW - HOUR_MS).toISOString(),
      refId: 's-000000000001',
    });
    // The lane relaunched BOUND: its own note names vi-abcdef123456.
    const rows = [
      bareRow({
        state: 'failed',
        note: 'failed:escalate:vi-abcdef123456:09-brief.md',
        taskId: 'vi-abcdef123456',
        lastTransitionAt: TS2,
      }),
    ];
    const r = await runWithAll(rows);
    assert.equal(r.touched, 1);
    const alerts = readInfraAlerts(alertsPath);
    assert.equal(
      alerts[`${ADOPT_LANE}:09-brief.md`].taskId,
      'vi-abcdef123456',
      'the candidate own binding wins',
    );
    assert.notEqual(alerts[`${ADOPT_LANE}:09-brief.md`].taskId, 'vi-000000adopt0', 'never the stale adopted id');
  });

  it('legacy card-era turn bindings are superseded by a new unbound run', async () => {
    appendLaneAdoption(adoptPath, {
      laneId: ADOPT_LANE,
      taskId: 'vi-00adopted0001',
      conversation: '0_0',
      startedAt: TS1,
      adoptedAt: new Date(NOW - HOUR_MS).toISOString(),
      refId: 's-000000000001',
    });
    // Relaunch: a strictly newer started token makes this a NEW run.
    const relaunched = bareRow({
      startedAt: TS2,
      lastTransitionAt: TS2,
      lastStartedAt: TS2,
      pid: 999,
    });
    const r = await runWithAll([relaunched]);
    assert.deepEqual(r.detail?.adopted, [ADOPT_LANE], 'the new run re-records');
    assert.equal(existsSync(alertsPath), false, 'a running run writes no attention row — cards are gone');
    const entry = readLaneAdoptions(adoptPath).get(ADOPT_LANE);
    assert.ok(entry);
    assert.equal(entry.taskId, '', 'the dead card-era turn is superseded');
    assert.equal(entry.startedAt, TS2, 'lane.sh can never pick the dead turn up again');
  });
});

describe('async-escalation-router — WP-I unbound predicate + adoption identity (pure)', () => {
  it('isUnboundRunRow: only started/running rows with no tt-/vi- id in the note', () => {
    assert.equal(isUnboundRunRow(bareRow()), true);
    assert.equal(isUnboundRunRow(bareRow({ state: 'started', note: 'started', lastStartedAt: TS1 })), true);
    assert.equal(isUnboundRunRow(bareRow({ note: 'running:vi-abcdef123456:09-brief.md', taskId: 'vi-abcdef123456' })), false);
    assert.equal(isUnboundRunRow(bareRow({ note: 'running:tt-d30372c4cc4b:WP-1.md' })), false, 'tt- binds too');
    assert.equal(isUnboundRunRow(bareRow({ taskId: 'vi-abcdef123456' })), false, 'a parsed task id binds even without a note');
    for (const state of ['blocked', 'done', 'failed', 'escalated'] as const) {
      assert.equal(isUnboundRunRow(bareRow({ state, note: `${state}::x.md` })), false, `${state} is not a surface state`);
    }
    assert.equal(isUnboundRunRow(bareRow({ note: undefined })), true, 'a missing note is still unbound');
  });

  it('selectUnboundRuns: one candidate per lane, newest transition wins a collision', () => {
    const rows = [
      bareRow({ lastTransitionAt: TS1 }),
      bareRow({ lastTransitionAt: TS2 }),
      bareRow({ laneId: 'other', lastTransitionAt: TS1 }),
    ];
    const picked = selectUnboundRuns(rows);
    assert.equal(picked.length, 2);
    const bare = picked.find((c) => c.laneId === ADOPT_LANE);
    assert.equal(bare?.lastStartedAt, TS1);
    assert.equal(bare?.lastTransitionAt, TS2, 'the newest copy of the lane wins');
  });

  it('isNewRunForAdoption: only a strictly newer started token is a new run', () => {
    assert.equal(isNewRunForAdoption('', TS2), false, 'no stored witness — never a new run');
    assert.equal(isNewRunForAdoption(TS1, null), false, 'no current witness — never a new run');
    assert.equal(isNewRunForAdoption(TS1, TS1), false, 'same run');
    assert.equal(isNewRunForAdoption(TS1, TS2), true, 'relaunch');
    assert.equal(isNewRunForAdoption(TS2, TS1), false);
  });

  it('adoptionRefId: conforming shape, deterministic per run identity, distinct per relaunch', () => {
    const c = { laneId: ADOPT_LANE, state: 'running' as const, lastStartedAt: TS1, lastTransitionAt: TS1 };
    const refId = adoptionRefId(c);
    assert.match(refId, /^s-[0-9a-f]{12}$/, 'ref shape');
    assert.equal(adoptionRefId({ ...c, lastTransitionAt: TS2 }), refId, 'the same run keeps one ref');
    assert.notEqual(adoptionRefId({ ...c, lastStartedAt: TS2 }), refId, 'a new run gets a new ref');
  });
});
