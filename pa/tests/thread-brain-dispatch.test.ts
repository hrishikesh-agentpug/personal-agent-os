// thread-brain-dispatch — the executor module of the per-thread quiet trigger
// (SPEC plans/2026-11-17-thread-brain-resume-SPEC.md, WP-A).
//
// Every external seam is injected: the session validator, the resume-args
// lookup, the failover dispatch, the secret loader, the blackboard lock
// (acquire + release), the clock and the JSONL trail. Zero real dispatches.
// The lane/brain files are read through the REAL default reader against a
// temp PA_HOME, so G-QUIET's byte-identity proof sees the same bytes the
// production path sees. The default parseBrainStamp export is exercised
// for real (tests stamp semantics directly).

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  dispatchBrainTurn,
  pickSessionAndWorkdir,
  buildBriefingSection,
  buildBrainTurnPrompt,
  parseBrainStamp,
  BRAIN_TURN_TIMEOUT_MS,
  BRAIN_TURN_RESOURCE_PREFIX,
  BRAIN_TURN_LOCK_PREFIX,
  BRAIN_BRIEFING_TURN_CAP,
  BRAIN_BRIEFING_MAX_CHARS,
} from '../src/lib/thread-brain-dispatch.js';
import { BRAIN_TASK_PROMPT, BRAIN_TASK_TITLE } from '../src/lib/topic-tasks.js';
import { memberReachEnv } from '../src/lib/knowledge-spaces.js';
import type { RunOptions } from '../src/types.js';

let dir: string;
const KEY = '0_9';
const FROZEN_KEY = '-1000000000000_1040';
const NOW = Date.parse('2026-11-17T12:00:00.000Z');
const COVERS = '2026-11-01T00:00:00.000Z';
const COVERS_MS = Date.parse(COVERS);
const TURN = '2026-11-17T09:00:00.000Z'; // 3 h old at NOW — quiet
const TURN_MS = Date.parse(TURN);

/** A lane record as the vi server's thread store persists it (the fields the
 *  executor reads: status, updatedAt, goal, lastResult, workdir, session). */
function laneRec(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 't-1',
    n: 1,
    title: 'Fixture turn',
    goal: 'Do the thing',
    lastResult: 'Did the thing',
    status: 'done',
    createdAt: TURN,
    updatedAt: TURN,
    workdir: '',
    runSeq: 1,
    attempts: 0,
    pendingInput: [],
    ...over,
  };
}

function claudeSession(sessionId = 'sess-claude-1'): Record<string, unknown> {
  return { session_id: sessionId, worker: 'claude', started_at: new Date(NOW - 60_000).toISOString() };
}

function stampLine(covers: string): string {
  return `<!-- topic-brain: consolidated=${covers} covers=${covers} -->`;
}

async function seedBrain(key: string, covers: string): Promise<void> {
  const brainDir = join(dir, 'topic-brains', key);
  await mkdir(brainDir, { recursive: true });
  await writeFile(join(brainDir, 'BRAIN.md'), `${stampLine(covers)}\n# Fixture topic\n\nBody.\n`, 'utf8');
}

async function seedLane(key: string, records: Array<Record<string, unknown>>): Promise<void> {
  const storeDir = join(dir, 'voice-inbox', 'lane-threads');
  await mkdir(storeDir, { recursive: true });
  const obj: Record<string, unknown> = {};
  for (const r of records) obj[String(r.id)] = r;
  await writeFile(join(storeDir, `${key}.json`), JSON.stringify(obj), 'utf8');
}

interface DispatchCall {
  prompt: string;
  options: RunOptions;
}

interface TrailCall {
  key: string;
  line: Record<string, unknown>;
}

interface Harness {
  deps: Parameters<typeof dispatchBrainTurn>[1];
  calls: DispatchCall[];
  locks: Array<{ resource: string; agent: string; pid: number; timeoutMs: number; contextId?: string }>;
  released: Array<{ resource: string; agent: string; contextId?: string }>;
  trails: TrailCall[];
}

/** runWithFailover fake: serves the preferred worker when one is pinned, so
 *  the resumed arm reads 'resumed'; overridable per test (failover hop). */
function makeHarness(over: Record<string, unknown> = {}, serveWorker?: (options: RunOptions) => string): Harness {
  const calls: DispatchCall[] = [];
  const locks: Harness['locks'] = [];
  const released: Harness['released'] = [];
  const trails: TrailCall[] = [];
  const deps = {
    laneSessionValidFn: (async () => true) as any,
    resumeArgsFn: ((session: { worker: string; session_id: string }, workerName: string) =>
      workerName === session.worker ? ['--resume', session.session_id] : undefined) as any,
    runWithFailoverFn: (async (prompt: string, options: RunOptions) => {
      calls.push({ prompt, options });
      const worker = serveWorker ? serveWorker(options) : (options.preferredWorker as string | undefined) ?? 'agy';
      return { result: { success: true, output: 'Brain updated: covers advanced.\nsecond line', exitCode: 0 }, worker };
    }) as any,
    loadSecretsFn: (async () => ({ TEST_SECRET: 's' })) as any,
    acquireLockFn: (async (resource: string, agent: string, pid: number, timeoutMs: number, contextId?: string) => {
      locks.push({ resource, agent, pid, timeoutMs, contextId });
      return true;
    }) as any,
    releaseLockFn: (async (resource: string, agent: string, contextId?: string) => {
      released.push({ resource, agent, contextId });
    }) as any,
    nowFn: () => new Date(NOW),
    appendTrailFn: (async (key: string, line: Record<string, unknown>) => {
      trails.push({ key, line });
    }) as any,
    ...over,
  };
  return { deps: deps as Parameters<typeof dispatchBrainTurn>[1], calls, locks, released, trails };
}

const input = (over: Partial<{ key: string; turnTsMs: number; coversMs: number }> = {}) => ({
  key: KEY,
  turnTsMs: TURN_MS,
  coversMs: COVERS_MS,
  ...over,
});

beforeEach(async () => {
  dir = await createTempPaHome();
  await mkdir(join(dir, 'topic-brains'), { recursive: true });
});

afterEach(async () => {
  await cleanup(dir);
});

describe('thread-brain-dispatch (WP-A)', () => {
  it('G-FROZEN: a frozen telegram-era key is refused before any lock or dispatch', async () => {
    await seedBrain(FROZEN_KEY, COVERS);
    await seedLane(FROZEN_KEY, [laneRec()]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input({ key: FROZEN_KEY }), h.deps);

    assert.equal(out.mode, 'skipped');
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'frozen-key');
    assert.equal(h.calls.length, 0, 'never dispatched');
    assert.equal(h.locks.length, 0, 'never locked');
    assert.equal(h.trails.length, 0);
  });

  it('a topic-brains dir with no BRAIN.md is skipped as no-brain-file', async () => {
    await seedLane(KEY, [laneRec()]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.mode, 'skipped');
    assert.equal(out.reason, 'no-brain-file');
    assert.equal(h.calls.length, 0);
    assert.equal(h.locks.length, 0, 'the brain read precedes the lock (spec order b→c): this path skips before locking');
  });

  it('a busy per-key lock reads as skipped/already-running and never dispatches', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec()]);
    const h = makeHarness({ acquireLockFn: async () => false });

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.mode, 'skipped');
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'already-running');
    assert.equal(h.calls.length, 0);
    assert.equal(h.released.length, 0, 'nothing acquired, nothing released');
  });

  it('a corrupt lane store file is a fail-open skip (lane-store-unreadable)', async () => {
    await seedBrain(KEY, COVERS);
    const storeDir = join(dir, 'voice-inbox', 'lane-threads');
    await mkdir(storeDir, { recursive: true });
    await writeFile(join(storeDir, `${KEY}.json`), '{not json', 'utf8');
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.mode, 'skipped');
    assert.equal(out.reason, 'lane-store-unreadable');
    assert.equal(h.calls.length, 0);
  });

  it('lane-became-active: a turn newer than the candidate ts aborts the dispatch', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec({ id: 't-2', updatedAt: '2026-11-17T10:00:00.000Z' })]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps); // turnTsMs is the OLD turn

    assert.equal(out.mode, 'skipped');
    assert.equal(out.reason, 'lane-became-active');
    assert.equal(h.calls.length, 0);
  });

  it('lane-became-active: a running record aborts the dispatch', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [
      laneRec({ id: 't-1' }),
      laneRec({ id: 't-2', status: 'running', updatedAt: '2026-11-17T08:00:00.000Z', session: claudeSession('sess-live') }),
    ]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.mode, 'skipped');
    assert.equal(out.reason, 'lane-became-active');
    assert.equal(h.calls.length, 0);
  });

  it('G-RESUME: the captured session attaches per hop — own worker gets resume args, a foreign hop gets none, preferredWorker is pinned', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec({ session: claudeSession() })]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(h.calls.length, 1);
    const { options } = h.calls[0];
    assert.equal(options.preferredWorker, 'claude', 'the session worker is pinned');
    assert.deepEqual(options.getExtraArgs?.({ name: 'claude' } as any), ['--resume', 'sess-claude-1']);
    assert.equal(options.getExtraArgs?.({ name: 'codex' } as any), undefined, 'a foreign hop starts fresh');
    assert.equal(options.getExtraArgs?.({ name: 'zclaude' } as any), undefined, 'a non-compatible sibling is foreign under the injected gate');
    assert.equal('candidateOrder' in options, false, 'no candidateOrder');
    assert.equal('onSessionId' in options, false, 'onSessionId deliberately omitted — vi owns its store');
    assert.equal(out.mode, 'resumed', 'the SERVING worker (returned by the dispatch) carried resume args');
    assert.equal(out.worker, 'claude');
    assert.equal(out.ok, true);
  });

  it('covers=0 is never resumed: a valid captured session still dispatches fresh', async () => {
    await seedBrain(KEY, '1970-01-01T00:00:00.000Z'); // covers=epoch: never consolidated
    await seedLane(KEY, [laneRec({ session: claudeSession() })]); // a VALID captured session exists
    const h = makeHarness(); // laneSessionValidFn: async () => true

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(h.calls.length, 1);
    const { options } = h.calls[0];
    assert.equal(options.getExtraArgs?.({ name: 'claude' } as any), undefined, 'no resume args on any hop');
    assert.equal('preferredWorker' in options, false, 'no pinned worker');
    assert.equal(out.mode, 'fresh', 'a covers=0 brain always runs fresh, never resumed');
    assert.ok(h.calls[0].prompt.includes('Turns to consolidate'), 'the D4 briefing still rides the prompt');
  });

  it('covers>0 still resumes: the G-RESUME path is unchanged', async () => {
    await seedBrain(KEY, COVERS); // non-zero covers
    await seedLane(KEY, [laneRec({ session: claudeSession() })]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.mode, 'resumed', 'covers>0 with a valid captured session still resumes');
  });

  it('serving-worker honesty: a failover hop without resume args reports mode fresh', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec({ session: claudeSession() })]);
    const h = makeHarness({}, () => 'codex'); // the ladder served a foreign hop

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.mode, 'fresh', 'mode names the SERVING worker, not the preference');
    assert.equal(out.worker, 'codex');
    assert.equal(out.ok, true);
  });

  it('fresh path: no captured session → no pin, no resume args, briefing block present', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec()]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(h.calls.length, 1);
    const { options, prompt } = h.calls[0];
    assert.equal(options.preferredWorker, undefined);
    assert.equal(options.getExtraArgs?.({ name: 'claude' } as any), undefined);
    assert.equal(out.mode, 'fresh');
    assert.ok(prompt.startsWith(BRAIN_TASK_PROMPT), 'the base prompt is verbatim');
    assert.ok(prompt.includes('## Turns to consolidate'), 'the briefing block rides the fresh arm too');
    assert.ok(prompt.includes('Request: Do the thing'));
    assert.ok(prompt.includes('Reply: Did the thing'));
  });

  it('fresh path: a session that fails validation dispatches unpinned with the briefing', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec({ session: claudeSession() })]);
    const h = makeHarness({ laneSessionValidFn: async () => false });

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(h.calls[0].options.preferredWorker, undefined);
    assert.equal(h.calls[0].options.getExtraArgs?.({ name: 'claude' } as any), undefined);
    assert.equal(out.mode, 'fresh');
    assert.ok(h.calls[0].prompt.includes('## Turns to consolidate'));
  });

  it('the briefing caps at 20 turns', async () => {
    await seedBrain(KEY, COVERS);
    const records = Array.from({ length: 30 }, (_, i) =>
      laneRec({ id: `t-${i}`, updatedAt: new Date(COVERS_MS + 60_000 + i * 1_000).toISOString(), goal: 'g', lastResult: 'r' }),
    );
    // the newest turn IS the candidate turn — the pre-dispatch re-check demands equality
    const newest = COVERS_MS + 60_000 + 29 * 1_000;
    records.push(laneRec({ id: 't-newest', updatedAt: new Date(newest).toISOString(), goal: 'g', lastResult: 'r' }));
    await seedLane(KEY, records);
    const h = makeHarness();

    await dispatchBrainTurn(input({ turnTsMs: newest }), h.deps);

    const briefing = h.calls[0].prompt.slice(BRAIN_TASK_PROMPT.length + 2);
    const turns = (briefing.match(/\nRequest: /g) ?? []).length;
    assert.equal(BRAIN_BRIEFING_TURN_CAP, 20);
    assert.ok(turns <= BRAIN_BRIEFING_TURN_CAP, `expected ≤20 turns, got ${turns}`);
    assert.ok(turns >= 15, `expected the cap to bind (30 were available), got ${turns}`);
    // newest-first selection, reversed to chronological order
    const stamps = [...briefing.matchAll(/\n## (2026-11-0\dT[\d:.]+Z)\n/g)].map((m) => m[1]);
    const sorted = [...stamps].sort();
    assert.deepEqual(stamps, sorted, 'chronological order after the newest-first selection');
  });

  it('the briefing caps total size at 16000 chars — a turn that does not fit is dropped whole', async () => {
    await seedBrain(KEY, COVERS);
    const bigGoal = 'G'.repeat(800);
    const bigReply = 'R'.repeat(1600);
    const records = Array.from({ length: 25 }, (_, i) =>
      laneRec({ id: `t-${i}`, updatedAt: new Date(COVERS_MS + 60_000 + i * 1_000).toISOString(), goal: bigGoal, lastResult: bigReply }),
    );
    const newest = COVERS_MS + 60_000 + 24 * 1_000;
    records.push(laneRec({ id: 't-newest', updatedAt: new Date(newest).toISOString(), goal: bigGoal, lastResult: bigReply }));
    await seedLane(KEY, records);
    const h = makeHarness();

    await dispatchBrainTurn(input({ turnTsMs: newest }), h.deps);

    const briefing = h.calls[0].prompt.slice(BRAIN_TASK_PROMPT.length + 2);
    const header = briefing.slice(0, briefing.indexOf('\n'));
    const body = briefing.slice(header.length + 1);
    assert.equal(BRAIN_BRIEFING_MAX_CHARS, 16_000);
    assert.ok(body.length <= BRAIN_BRIEFING_MAX_CHARS, `briefing body ${body.length} must fit the 16k cap`);
    const turns = (briefing.match(/\nRequest: /g) ?? []).length;
    assert.ok(turns < 25, `oversized turns were dropped whole (${turns} of 25 included)`);
    assert.ok(turns > 5, 'the cap is not so tight it drops everything');
  });

  it('briefing window boundary: a record AT exactly covers= is excluded (strictly after only)', async () => {
    const briefing = buildBriefingSection(
      [
        laneRec({ id: 'a', updatedAt: COVERS, goal: 'at-covers', lastResult: 'x' }),
        laneRec({ id: 'b', updatedAt: new Date(COVERS_MS + 1).toISOString(), goal: 'after-covers', lastResult: 'y' }),
      ],
      COVERS_MS,
    );
    assert.ok(briefing.includes('after-covers'));
    assert.equal(briefing.includes('at-covers'), false);
    assert.ok(briefing.startsWith('## Turns to consolidate (since covers=2026-11-01T00:00:00.000Z)'));
  });

  it('an empty briefing window renders as the bare prompt (byte-identity of BRAIN_TASK_PROMPT)', () => {
    assert.equal(buildBrainTurnPrompt(''), BRAIN_TASK_PROMPT, 'the base prompt is never edited');
    assert.equal(BRAIN_TASK_TITLE, 'Automatic brain upkeep (hidden)');
    const withBriefing = buildBrainTurnPrompt('## Turns to consolidate');
    assert.equal(withBriefing, `${BRAIN_TASK_PROMPT}\n\n## Turns to consolidate`);
    assert.equal(buildBriefingSection([], COVERS_MS), '');
    assert.equal(buildBriefingSection([laneRec({ updatedAt: '2026-10-01T00:00:00.000Z' })], COVERS_MS), '');
  });

  it('dispatch options shape: resource, contextId, timeout, cwd, secrets env', async () => {
    await seedBrain(KEY, COVERS);
    const workdir = join(dir, 'work');
    await seedLane(KEY, [laneRec({ workdir, session: claudeSession() })]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps);

    const { options } = h.calls[0];
    assert.equal(options.cwd, workdir, 'the record workdir wins when non-empty');
    assert.equal(options.timeout, BRAIN_TURN_TIMEOUT_MS);
    assert.equal(BRAIN_TURN_TIMEOUT_MS, 20 * 60_000);
    assert.equal(options.resource, `${BRAIN_TURN_RESOURCE_PREFIX}${KEY}`);
    assert.equal(BRAIN_TURN_RESOURCE_PREFIX, 'pwa-brain-');
    assert.match(options.contextId ?? '', /^brain-0_9-[0-9a-f]{8}$/);
    assert.deepEqual(options.env, { TEST_SECRET: 's' });
    assert.equal(out.ok, true);
  });

  it('dispatch options shape: the default workdir is the topic-brains dir; getEnv carries exactly PA_WORKER_CLI; no routing env anywhere', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec()]);
    const h = makeHarness();

    await dispatchBrainTurn(input(), h.deps);

    const { options } = h.calls[0];
    assert.equal(options.cwd, join(dir, 'topic-brains', KEY), 'empty record workdir falls back to the brain dir');
    const hopEnvs: Array<Record<string, string>> = [];
    const envs = [{ ...(options.env ?? {}) }];
    // exercise getEnv for a few hop shapes and collect every env the dispatch produces
    for (const name of ['agy', 'claude', 'zclaude', 'codex']) {
      const e = options.getEnv?.({ name } as any);
      if (e) hopEnvs.push(e);
    }
    assert.deepEqual(hopEnvs, [
      { PA_WORKER_CLI: 'agy' },
      { PA_WORKER_CLI: 'claude' },
      { PA_WORKER_CLI: 'zclaude' },
      { PA_WORKER_CLI: 'codex' },
    ], 'getEnv keys are exactly { PA_WORKER_CLI } — model/effort honestly absent');
    for (const e of [...envs, ...hopEnvs]) {
      for (const k of Object.keys(e)) {
        assert.equal(k.startsWith('PA_ROUTING_'), false, `no routing provenance key on a maintenance dispatch: ${k}`);
      }
    }
  });

  it('G-QUIET: the lane store file is byte-identical across a full dispatch', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec({ session: claudeSession() })]);
    const lanePath = join(dir, 'voice-inbox', 'lane-threads', `${KEY}.json`);
    const before = await readFile(lanePath, 'utf8');
    const h = makeHarness();

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.ok, true, 'the dispatch actually ran (the identity proof is not vacuous)');
    const after = await readFile(lanePath, 'utf8');
    assert.equal(after, before, 'a brain turn must never write a lane record — byte-identical');
  });

  it('the trail line lands with the outcome shape, covers re-read and output head', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec({ session: claudeSession() })]);
    // The fake dispatch ADVANCES the brain stamp, like the real turn would.
    const h = makeHarness({
      runWithFailoverFn: async (prompt: string, options: RunOptions) => {
        (h as any).calls.push({ prompt, options });
        await writeFile(join(dir, 'topic-brains', KEY, 'BRAIN.md'), `${stampLine(TURN)}\n# Fixture topic\n\nBody.\n`, 'utf8');
        return { result: { success: true, output: 'Brain updated: covers advanced.\nsecond line', exitCode: 0 }, worker: 'claude' };
      },
    });

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.mode, 'resumed');
    assert.equal(out.coversBeforeMs, COVERS_MS);
    assert.equal(out.coversAfterMs, TURN_MS, 'covers re-read after the turn');
    assert.equal(out.outputHead, 'Brain updated: covers advanced.');
    assert.equal(h.trails.length, 1);
    const line = h.trails[0].line;
    assert.equal(line.key, KEY);
    assert.equal(line.mode, 'resumed');
    assert.equal(line.worker, 'claude');
    assert.equal(line.ok, true);
    assert.equal(line.coversBefore, COVERS_MS);
    assert.equal(line.coversAfter, TURN_MS);
    assert.equal(line.outputHead, 'Brain updated: covers advanced.');
    assert.equal(typeof line.ts, 'string');
    assert.match(String(line.ts), /^2026-11-17T12:00/);
  });

  it('the D5 lock is per-key, try-once (timeout 0), and released in finally', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec({ session: claudeSession() })]);
    const h = makeHarness();

    await dispatchBrainTurn(input(), h.deps);

    assert.equal(h.locks.length, 1);
    const lock = h.locks[0];
    assert.equal(lock.resource, `${BRAIN_TURN_LOCK_PREFIX}${KEY}`);
    assert.equal(BRAIN_TURN_LOCK_PREFIX, 'thread-brain-turn:');
    assert.equal(lock.agent, 'thread-brain-dispatch');
    assert.equal(lock.timeoutMs, 0, 'try-once — a busy lock skips, it never waits');
    assert.equal(typeof lock.pid, 'number');
    assert.match(lock.contextId ?? '', /^brain-0_9-[0-9a-f]{8}$/);
    assert.equal(h.released.length, 1, 'released even though the dispatch succeeded');
    assert.deepEqual(h.released[0], { resource: lock.resource, agent: 'thread-brain-dispatch', contextId: lock.contextId });
  });

  it('the lock is released on a dispatch failure too', async () => {
    await seedBrain(KEY, COVERS);
    await seedLane(KEY, [laneRec({ session: claudeSession() })]);
    const h = makeHarness({
      runWithFailoverFn: async () => ({ result: { success: false, output: '', error: 'boom', exitCode: 1 }, worker: 'agy' }),
    });

    const out = await dispatchBrainTurn(input(), h.deps);

    assert.equal(out.mode, 'fresh');
    assert.equal(out.ok, false);
    assert.equal(h.released.length, 1, 'release in finally');
    assert.equal(h.trails.length, 1, 'a failed dispatch still leaves a trail line');
    assert.equal(h.trails[0].line.ok, false);
  });

  it('pickSessionAndWorkdir: newest valid candidate record wins; running/queued records are never candidates', () => {
    const older = laneRec({ id: 't-1', updatedAt: '2026-11-17T08:00:00.000Z', session: claudeSession('sess-old') });
    const newer = laneRec({ id: 't-2', updatedAt: TURN, session: claudeSession('sess-new') });
    const live = laneRec({ id: 't-3', updatedAt: '2026-11-17T10:00:00.000Z', status: 'running', session: claudeSession('sess-live') });
    const queued = laneRec({ id: 't-4', updatedAt: '2026-11-17T10:30:00.000Z', status: 'queued', session: claudeSession('sess-queued') });
    const sessionless = laneRec({ id: 't-5', updatedAt: '2026-11-17T09:30:00.000Z' });

    const picked = pickSessionAndWorkdir([older, newer, live, queued, sessionless], KEY);
    assert.equal(picked.session?.session_id, 'sess-new', 'newest settled session wins');
    assert.equal(picked.workdir, join(dir, 'topic-brains', KEY), 'empty record workdir falls back to the brain dir');

    const onlyLive = pickSessionAndWorkdir([live, queued], KEY);
    assert.equal(onlyLive.session, undefined);

    // spec edit 6: the workdir comes from the SESSION record — a record with
    // a workdir but no session contributes neither.
    const withWorkdir = pickSessionAndWorkdir([laneRec({ workdir: 'D:/tmp/work' })], KEY);
    assert.equal(withWorkdir.workdir, join(dir, 'topic-brains', KEY));
    assert.equal(withWorkdir.session, undefined);
    const sessionAndWorkdir = pickSessionAndWorkdir([laneRec({ workdir: 'D:/tmp/work', session: claudeSession('sess-wd') })], KEY);
    assert.equal(sessionAndWorkdir.workdir, 'D:/tmp/work', 'the session record workdir wins when non-empty');
    assert.equal(sessionAndWorkdir.session?.session_id, 'sess-wd');
  });

  it('parseBrainStamp (moved block): epoch-0 on garbage, stamp under the H1 read, folded-into captured, 4 KiB window', () => {
    assert.deepEqual(parseBrainStamp('# No stamp\n\nBody.\n'), { coversMs: 0, covers: '', foldedInto: null });
    assert.deepEqual(parseBrainStamp('garbage <!-- not a stamp'), { coversMs: 0, covers: '', foldedInto: null });
    const under = parseBrainStamp(`# Title\n${stampLine(TURN)}\nbody`);
    assert.equal(under.coversMs, TURN_MS);
    assert.equal(under.covers, TURN);
    assert.equal(under.foldedInto, null);
    const folded = parseBrainStamp(`# Title\n<!-- topic-brain: consolidated=${COVERS} covers=${COVERS} folded-into=0_9 -->\n`);
    assert.equal(folded.foldedInto, '0_9');
    // A stamp pushed past the 4 KiB header window is not the stamp of this brain.
    const filler = '#' + 'x'.repeat(4300);
    assert.deepEqual(parseBrainStamp(`${filler}\n${stampLine(TURN)}\n`), { coversMs: 0, covers: '', foldedInto: null });
    // Unparseable covers value → epoch 0 (stale — the safe direction).
    assert.equal(parseBrainStamp(`${stampLine('not-a-date')}\n`).coversMs, 0);
  });
});

// WP-4 (account-isolation wave W3, 2026-11-26): a member lane's brain turn
// reaches only her own space — the dispatch computes memberReachEnv BEFORE the
// dispatch, stamps both reach keys into getEnv's member arm next to the landed
// tenant stamps, and a member lane whose reach cannot be resolved never
// spawns a worker at all (skip 'member-reach-unavailable').
describe('thread-brain-dispatch member reach stamp (WP-4)', () => {
  const MEMBER_KEY = '0_9.t-1700000000001';
  const TENANT_ID = 't-1700000000001';

  it('a member lane stamps PA_MEMBER_SPACE_DIR and PA_COMMON_SPACE_DIR into getEnv, equal to memberReachEnv', async () => {
    await seedBrain(MEMBER_KEY, COVERS);
    await seedLane(MEMBER_KEY, [laneRec()]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input({ key: MEMBER_KEY }), h.deps);

    assert.equal(h.calls.length, 1, 'the member brain turn dispatched');
    assert.equal(out.ok, true);
    const { options } = h.calls[0];
    const env = options.getEnv?.({ name: 'claude' } as any) as Record<string, string>;
    const reach = memberReachEnv(TENANT_ID);
    assert.ok(reach, 'memberReachEnv must resolve for a well-formed tenant id');
    assert.equal(env.PA_MEMBER_SPACE_DIR, reach.PA_MEMBER_SPACE_DIR, 'PA_MEMBER_SPACE_DIR must equal memberReachEnv output');
    assert.equal(env.PA_MEMBER_SPACE_DIR, join(dir, 'spaces', 'members', TENANT_ID), 'the member dir is spaces/members/<id>');
    assert.equal(env.PA_COMMON_SPACE_DIR, reach.PA_COMMON_SPACE_DIR, 'PA_COMMON_SPACE_DIR must equal memberReachEnv output');
    assert.equal(env.PA_COMMON_SPACE_DIR, join(dir, 'spaces', 'common'), 'the common dir is spaces/common');
    // the landed member stamps survive beside the reach keys
    assert.equal(env.PA_WORKER_TENANT_ROLE, 'member');
    assert.equal(env.PA_VOICE_INBOX_TENANT, TENANT_ID);
    // the common space itself is never created by the stamp (the publisher owns it)
    assert.equal(existsSync(join(dir, 'spaces', 'common')), false, 'the reach stamp must not create the common dir');
  });

  it('an unresolvable member reach (spaces root is a FILE) skips as member-reach-unavailable with ZERO dispatches', async () => {
    await writeFile(join(dir, 'spaces'), 'not a directory', 'utf8'); // mkdir under it throws → reach null
    await seedBrain(MEMBER_KEY, COVERS);
    await seedLane(MEMBER_KEY, [laneRec()]);
    const h = makeHarness();

    const out = await dispatchBrainTurn(input({ key: MEMBER_KEY }), h.deps);

    assert.equal(out.mode, 'skipped');
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'member-reach-unavailable');
    assert.equal(out.coversBeforeMs, COVERS_MS, 'the skip carries the covers stamp like the adjacent pre-dispatch skips');
    assert.equal(h.calls.length, 0, 'no worker spawn when the member reach cannot be resolved');
    assert.equal(h.trails.length, 0, 'a skip leaves no trail line');
  });
});
