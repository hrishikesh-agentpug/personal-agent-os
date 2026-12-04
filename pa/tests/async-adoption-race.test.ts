// WP-5 (2026-11-08): the unbound-run adoption RACE. The binding of a lane run
// (`running:<vi-…>:<brief>`) can arrive minutes AFTER its binding-less `started`
// token; the adoption arm used to adopt off `started` and mint a false
// "A background job has no conversation to report into" card (live instance:
// lane glance-steer, started 10:54:37Z / 10:55:26Z, adopted 10:56:06Z, bound
// `running:vi-dc116f869137` only at 10:59:58Z).
//
// 2026-11-11: the minted inbox card is GONE (operator feedback: machine-speak
// must not appear in the inbox; the System surface already observes every lane
// run). 2026-11-17: the escalation itself never delivers either — a
// `failed:escalate` outcome is an ATTENTION-STORE record (infra-alerts.json
// under the temp PA_HOME), never a conversation card, and the delivery seam is
// gone from the router (there is nothing left to spy on). The regression guard
// is "no attention row except a real escalation, and its taskId is the run's
// OWN binding" plus the adoption-store behavior: inside the grace window no
// entry; past it, an entry with an EMPTY task id, once per run.
//
// These tests cross the seam: REAL producer output (readLiveAsyncWork reading
// observation lines in the lane writer's exact printf shape, modelled on the
// real dispatch-lane-glance-steer.jsonl) into the REAL consumer
// (runAsyncEscalationRouter). No hand-built row fixtures here.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  runAsyncEscalationRouter,
  readInfraAlerts,
  adoptionBindingGraceMs,
  ADOPTION_BINDING_GRACE_DEFAULT_MS,
} from '../src/lib/maintenance/jobs/async-escalation-router.js';
import { readLaneAdoptions } from '../src/lib/maintenance/jobs/lane-adoption-state.js';

const MIN = 60 * 1000;
const LANE = 'glance-steer';
const TASK = 'vi-dc116f869137';

describe('adoption binding race (real registry -> real router)', () => {
  let dir: string;
  let repoSlug: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    const { busRepoSlug } = await import('../src/lib/observations.js');
    const { repoRootFromModule } = await import('../src/lib/git-root.js');
    repoSlug = busRepoSlug(await repoRootFromModule(__filename));
  });
  afterEach(async () => {
    await cleanup(dir);
  });

  function line(note: string, ts: number, pid = process.pid): string {
    return (
      `{"ts":"${new Date(ts).toISOString()}","kind":"observed","source":"window","provider":"lane","session":"lane:${LANE}",` +
      `"repo":"${repoSlug}","pid":${pid},"dispatchId":"lane-${LANE}","note":"${note}",` +
      `"paths":["@dispatch:lane-${LANE}"]}\n`
    );
  }
  async function writeLane(lines: string[]) {
    const { observationFilePath, writerForDispatch } = await import('../src/lib/observations.js');
    await mkdir(join(dir, 'observations'), { recursive: true });
    await writeFile(observationFilePath(writerForDispatch(`lane-${LANE}`)), lines.join(''), 'utf8');
  }
  const adoptPath = () => join(dir, 'lane-adoption.jsonl');
  const alertsFile = () => join(dir, 'infra-alerts.json');
  async function pass(now: number) {
    const { readLiveAsyncWork } = await import('../src/lib/observations.js');
    return runAsyncEscalationRouter(now, {
      readLiveAsyncWork: (n) => readLiveAsyncWork(n ?? now),
      statePath: () => join(dir, 'esc-state.json'),
      alertsPath: alertsFile,
      adoptPath,
    });
  }
  it('the incident sequence (started x2, binding 5 min later) never delivers and never records', async () => {
    const t0 = Date.parse('2026-11-08T10:54:37.766Z');
    // Pass at 10:56:06 (the live adoption instant): only the two started lines exist.
    await writeLane([line('started', t0), line('started', t0 + 49 * 1000, 412)]);
    await pass(t0 + 89 * 1000);
    assert.equal(existsSync(alertsFile()), false, 'started-only inside the grace window is not unbound yet — and routes nothing');
    // Later passes while still binding-less but inside grace.
    await pass(t0 + 4 * MIN);
    assert.equal(existsSync(alertsFile()), false);
    // The binding arrives (real lines: both launches write running:<vi>).
    await writeLane([
      line('started', t0),
      line('started', t0 + 49 * 1000, 412),
      line(`running:${TASK}:glance-steer-followup-fixes`, t0 + 5 * MIN + 21 * 1000),
      line(`running:${TASK}:glance-steer-followup-fixes`, t0 + 5 * MIN + 22 * 1000, 412),
    ]);
    await pass(t0 + 6 * MIN);
    await pass(t0 + 30 * MIN);
    assert.equal(existsSync(alertsFile()), false, 'a bound RUNNING run routes no attention row and is never recorded');
    assert.equal(readLaneAdoptions(adoptPath()).size, 0);
  });

  it('started with no binding past the grace window records once, with an empty task id and no delivery', async () => {
    const t0 = Date.parse('2026-11-08T10:00:00.000Z');
    await writeLane([line('started', t0)]);
    await pass(t0 + 9 * MIN);
    assert.equal(readLaneAdoptions(adoptPath()).size, 0, 'no adoption entry inside the grace window');
    await pass(t0 + 11 * MIN);
    assert.equal(existsSync(alertsFile()), false, 'a started row routes no attention row — cards are gone');
    const entry = readLaneAdoptions(adoptPath()).get(LANE);
    assert.ok(entry, 'grace elapsed with no binding: record');
    assert.equal(entry.taskId, '', 'bookkeeping only — no minted turn');
    await pass(t0 + 12 * MIN);
    await pass(t0 + 20 * MIN);
    assert.equal(readLaneAdoptions(adoptPath()).get(LANE)?.startedAt, new Date(t0).toISOString(), 'recorded once per run');
  });

  it('a running run whose own token names no task is recorded at once, silently (the binding rides the first running line)', async () => {
    const t0 = Date.parse('2026-11-08T10:00:00.000Z');
    await writeLane([line('started', t0), line('running::09-brief.md', t0 + 30 * 1000)]);
    await pass(t0 + 90 * 1000);
    assert.equal(existsSync(alertsFile()), false, 'a running run routes no attention row');
    assert.equal(readLaneAdoptions(adoptPath()).get(LANE)?.taskId, '');
  });

  it('started -> terminal with no binding anywhere records; a terminal after a bound running line does not', async () => {
    const t0 = Date.parse('2026-11-08T10:00:00.000Z');
    // Unbound all the way: started then done (bare tokens, as lane.sh writes them).
    await writeLane([line('started', t0), line('done', t0 + 2 * MIN)]);
    await pass(t0 + 3 * MIN);
    assert.equal(readLaneAdoptions(adoptPath()).get(LANE)?.taskId, '', 'terminal + no binding in any token: record');

    // Bound run: lane.sh writes the terminal `done`/`escalated` token WITHOUT the
    // task id even on a bound lane, so the newest token alone must not decide.
    const { rm } = await import('fs/promises');
    await rm(adoptPath(), { force: true });
    await writeLane([
      line('started', t0),
      line(`running:${TASK}:b.md`, t0 + 1 * MIN),
      line('done', t0 + 2 * MIN),
    ]);
    await pass(t0 + 3 * MIN);
    assert.equal(readLaneAdoptions(adoptPath()).get(LANE), undefined, 'bound earlier in the run: not recorded');
  });

  it('own binding wins: a recorded run that later shows its binding gets its outcome on its OWN task (attention record, never a delivery)', async () => {
    const t0 = Date.parse('2026-11-08T10:00:00.000Z');
    await writeLane([line('started', t0)]);
    await pass(t0 + 11 * MIN);
    assert.equal(readLaneAdoptions(adoptPath()).get(LANE)?.taskId, '', 'the empty-taskId entry is harmless');
    // The run turns out bound after all (late binding) and then fails.
    await writeLane([
      line('started', t0),
      line(`running:${TASK}:b.md`, t0 + 12 * MIN),
      line(`failed:escalate:${TASK}:b.md`, t0 + 13 * MIN),
    ]);
    await pass(t0 + 14 * MIN);
    const alerts = readInfraAlerts(alertsFile());
    const esc = alerts[`${LANE}:b.md`];
    assert.ok(esc, 'the escalation is recorded on the attention feed');
    assert.equal(esc.taskId, TASK, 'the run own binding wins over the stale record');
    assert.notEqual(esc.taskId, 'vi-00ad0b7ed001', 'never the stale adopted id');
    assert.equal(Object.keys(alerts).length, 1, 'exactly one attention row — no delivery of any kind');
  });

  it('grace knob: default 10 min, positive-int env override, junk falls back', () => {
    assert.equal(ADOPTION_BINDING_GRACE_DEFAULT_MS, 600_000);
    assert.equal(adoptionBindingGraceMs({}), 600_000);
    assert.equal(adoptionBindingGraceMs({ PA_ADOPTION_BINDING_GRACE_MS: '120000' }), 120_000);
    assert.equal(adoptionBindingGraceMs({ PA_ADOPTION_BINDING_GRACE_MS: 'abc' }), 600_000);
    assert.equal(adoptionBindingGraceMs({ PA_ADOPTION_BINDING_GRACE_MS: '0' }), 600_000);
  });
});

describe('adoption binding race — tt- bindings', () => {
  it('a tt-bound lane (note tokens carry tt-) is bound for the registry: never adopted at its bare terminal token', async () => {
    const { readLiveAsyncWork } = await import('../src/lib/observations.js');
    const { mkdir, writeFile } = await import('fs/promises');
    const { observationFilePath, writerForDispatch, busRepoSlug } = await import('../src/lib/observations.js');
    const { repoRootFromModule } = await import('../src/lib/git-root.js');
    const tmp = await createTempPaHome();
    try {
      const slug = busRepoSlug(await repoRootFromModule(__filename));
      const t0 = Date.parse('2026-11-06T10:25:25.000Z');
      const mk = (note: string, ts: number) =>
        `{"ts":"${new Date(ts).toISOString()}","kind":"observed","source":"window","provider":"lane","session":"lane:ttlane","repo":"${slug}","pid":${process.pid},"dispatchId":"lane-ttlane","note":"${note}","paths":["@dispatch:lane-ttlane"]}\n`;
      await mkdir(join(tmp, 'observations'), { recursive: true });
      await writeFile(
        observationFilePath(writerForDispatch('lane-ttlane')),
        mk('started', t0) + mk('running:tt-2e320b8ccbbf:WP-1.md', t0 + 60_000) + mk('done', t0 + 120_000),
        'utf8',
      );
      const rows = await readLiveAsyncWork(t0 + 3 * MIN);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].state, 'done');
      assert.equal(rows[0].boundTaskId, 'tt-2e320b8ccbbf');
      const { selectUnboundRuns } = await import('../src/lib/maintenance/jobs/async-escalation-router.js');
      assert.equal(selectUnboundRuns(rows, t0 + 3 * MIN).length, 0);
    } finally {
      await cleanup(tmp);
    }
  });
});
