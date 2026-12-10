/**
 * Phase D WP-D10 tests (unified routing brain, SPEC §4.13) — the shared lane
 * dispatch builder:
 *
 *   PD1. `prepareLaneDispatch(job, deps, log)` returns the dispatch prompt
 *        (byte-pinned opening line) and the COMPLETE runWithFailover options —
 *        resource, a `pwa-lane-` contextId, and the topic-brains workdir.
 *   PD4/PD5 (SR-WP-D): the resume-refused fork's prompt carries the pinned
 *        `## Previous session log` pointer section when the
 *        `laneSessionTranscriptPath` seam exists and returns a path; absent
 *        seam or undefined path -> byte-identical fork prompt.
 *   PD6 (SR-WP-D verify fix): the BASE briefing renders the same pinned section
 *        when the job itself carries prior_session_path (the stamped record
 *        pointer reaches the first, sessionless dispatch).
 *
 * Fixtures (makeFixture/noopLog/makeExecPa/makeExecDeps) are copied verbatim
 * from `lane-executor-w4.test.ts`. Nothing here touches the live system.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelSourceEnv, operatorSelectEnv } from '../../../../pa/dist/src/lib/routing-provenance.js';
import { firstManualSelect } from '../../../../pa/dist/src/lib/model-router/dispatch-decision.js';
import type { LaneDispatchDecision, LaneDispatchInput } from '../../../../pa/dist/src/lib/model-router/dispatch-decision.js';
import type { ManualSelectResolved } from '../../../../pa/dist/src/lib/model-router/manual-select.js';
import {
  prepareLaneDispatch,
  type LaneDispatch,
  type LaneExecutorDeps,
  type LaneExecutorPa,
} from '../lane-executor.js';
import { captureLaneSession, isLaneSessionValid, resumeArgsForWorker } from '../../../../pa/dist/src/lib/lane-engine/session-resume.js';

// better-sqlite3 is pa's dependency; load it from there.
const Database = createRequire(new URL('../../../../pa/package.json', import.meta.url))('better-sqlite3');

interface Fixture {
  dir: string;
  viDir: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-d10-'));
  return { dir, viDir: join(dir, 'voice-inbox'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const noopLog = (): void => {};

/** The LaneExecutorPa surface stubbed end-to-end (w4 verbatim) — the real
 *  dispatch path (prepareLaneDispatch) runs, so
 *  runWithFailover is where the spy lands. */
function makeExecPa(over: Partial<LaneExecutorPa> = {}): LaneExecutorPa {
  return {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'fake-worker' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [],
    PWA_WORKER_RULES: 'rules',
    ...over,
  };
}

function makeExecDeps(fx: Fixture, over: Partial<LaneExecutorDeps> = {}): LaneExecutorDeps {
  return {
    pa: makeExecPa(),
    voiceInboxDir: fx.viDir,
    paHomeDir: join(fx.dir, 'pa-home'),
    repoRoot: fx.dir,
    logFn: noopLog,
    ...over,
  };
}

const PINNED_NOW = (): number => Date.parse('2026-09-29T00:00:00.000Z');

describe('phase D: prepareLaneDispatch (SPEC §4.13)', () => {
  it('PD1: returns the dispatch prompt and the complete runWithFailover options for one job', async () => {
    const fx = makeFixture();
    try {
      const deps = makeExecDeps(fx, { nowFn: PINNED_NOW });
      const job: LaneDispatch = {
        key: '0_5',
        th: 1,
        resource: 'pwa-0_5-th1',
        task_ids: ['vi-0123456789ab'],
        text: 'hello',
        q_id: 'rq-1',
        started_at: new Date(PINNED_NOW()).toISOString(),
      };
      const { prompt, options } = await prepareLaneDispatch(job, deps, noopLog);

      assert.ok(
        prompt.startsWith('You are executing a turn in conversation lane "0_5" (0_5) on the voice-inbox PWA channel.'),
        `prompt must open with the pinned lane line, got: ${prompt.slice(0, 120)}`,
      );
      assert.equal(options.resource, 'pwa-0_5-th1');
      assert.ok(String(options.contextId).startsWith('pwa-lane-'), `contextId must be pwa-lane-*, got: ${String(options.contextId)}`);
      assert.ok(String(options.cwd).endsWith(join('topic-brains', '0_5')), `cwd must be the lane workdir, got: ${String(options.cwd)}`);
    } finally {
        fx.cleanup();
    }
  });

  it('PD4 (SR-WP-D): the fork prompt carries the pinned Conversation-sessions section (transcript seam = the hint)', async () => {
    const fx = makeFixture();
    try {
      const transcriptCalls: Array<{ session: unknown; cwd: string | undefined }> = [];
      const pa = makeExecPa({
        isLaneSessionValid: async () => true,
        laneResumeArgsFor: () => undefined, // never resume-compatible -> the fork always runs
        laneSessionTranscriptPath: async (session, cwd) => {
          transcriptCalls.push({ session, cwd });
          return 'C:/fake/prior-transcript.jsonl';
        },
      });
      const deps = makeExecDeps(fx, { pa, nowFn: PINNED_NOW });
      const job: LaneDispatch = {
        key: '0_5',
        th: 1,
        resource: 'pwa-0_5-th1',
        task_ids: ['vi-0123456789ab'],
        text: 'hello',
        q_id: 'rq-3',
        started_at: new Date(PINNED_NOW()).toISOString(),
      };
      const { prompt } = await prepareLaneDispatch(job, deps, noopLog, {
        session: { session_id: 'sess-1', worker: 'claude', started_at: new Date(PINNED_NOW()).toISOString() },
        drainedText: 'follow-up',
        lastResult: 'prior answer',
      });

      assert.equal(transcriptCalls.length, 1, 'the transcript seam resolved once for the fork');
      assert.deepEqual(
        (transcriptCalls[0].session as { session_id: string }).session_id,
        'sess-1',
        'the seam got the captured session',
      );
      assert.ok(
        (transcriptCalls[0].cwd ?? '').endsWith(join('topic-brains', '0_5')),
        `the seam got the lane workdir, got: ${String(transcriptCalls[0].cwd)}`,
      );
      // The pinned section, verbatim, between ## Lane and ## Your turn.
      // Follow-ups v2 (2026-11-15): the fork's single-transcript section became
      // the conversation's session list (every CLI session, newest first, each
      // with its history hint) — the seam still supplies the hint.
      const sectionStart = prompt.indexOf('## Conversation sessions');
      assert.ok(sectionStart > prompt.indexOf('## Lane'), 'the section sits after ## Lane');
      assert.ok(sectionStart < prompt.indexOf('## Your turn'), 'the section sits before ## Your turn');
      assert.ok(
        prompt.includes(
          '## Conversation sessions\n'
          + "This conversation's earlier turns ran in these CLI sessions, newest first:\n"
          + '- claude session sess-1 (history probably at C:/fake/prior-transcript.jsonl)\n'
          + 'Find and read their history before you continue. Never assume its contents.\n\n'
          + '## Your turn',
        ),
        prompt,
      );
      assert.ok(prompt.includes('## Prior result\nprior answer'), 'the honest prior-result floor stays');
    } finally {
        fx.cleanup();
    }
  });

  it('PD5 (SR-WP-D): absent seam (or undefined path) -> the fork prompt is byte-identical, the session named without a hint', async () => {
    const fx = makeFixture();
    try {
      const job: LaneDispatch = {
        key: '0_5',
        th: 1,
        resource: 'pwa-0_5-th1',
        task_ids: ['vi-0123456789ab'],
        text: 'hello',
        q_id: 'rq-4',
        started_at: new Date(PINNED_NOW()).toISOString(),
      };
      const resume = {
        session: { session_id: 'sess-1', worker: 'claude', started_at: new Date(PINNED_NOW()).toISOString() },
        drainedText: 'follow-up',
        lastResult: 'prior answer',
      } as const;

      const noSeam = makeExecDeps(fx, {
        pa: makeExecPa({ isLaneSessionValid: async () => true, laneResumeArgsFor: () => undefined }),
        nowFn: PINNED_NOW,
      });
      const undefinedSeam = makeExecDeps(fx, {
        pa: makeExecPa({
          isLaneSessionValid: async () => true,
          laneResumeArgsFor: () => undefined,
          laneSessionTranscriptPath: async () => undefined,
        }),
        nowFn: PINNED_NOW,
      });

      const without = await prepareLaneDispatch(job, noSeam, noopLog, { ...resume });
      const withUndefined = await prepareLaneDispatch(job, undefinedSeam, noopLog, { ...resume });

      assert.equal(without.prompt, withUndefined.prompt, 'an undefined path is byte-identical to no seam');
      assert.ok(!without.prompt.includes('## Previous session log'), 'the retired single-transcript section never renders');
      // Follow-ups v2: the session is still NAMED (no history hint without a seam).
      assert.ok(without.prompt.includes('- claude session sess-1\nFind and read their history'), without.prompt);
      assert.ok(
        without.prompt.includes('## Goal\nhello\n\n## Prior result\nprior answer\n\n## New message\nfollow-up\n\n## Rules\nrules'),
        without.prompt,
      );
    } finally {
        fx.cleanup();
    }
  });

  it('PD6 (SR-WP-D verify fix): the BASE briefing renders the pinned section when the job carries prior_session_path', async () => {
    const fx = makeFixture();
    try {
      const deps = makeExecDeps(fx, { nowFn: PINNED_NOW });
      const withPointer: LaneDispatch = {
        key: '0_5',
        th: 1,
        resource: 'pwa-0_5-th1',
        task_ids: ['vi-0123456789ab'],
        text: 'hello',
        q_id: 'rq-5',
        started_at: new Date(PINNED_NOW()).toISOString(),
        prior_session_path: 'C:/fake/prior-transcript.jsonl',
      };
      const { prompt } = await prepareLaneDispatch(withPointer, deps, noopLog);
      const sectionStart = prompt.indexOf('## Previous session log');
      assert.ok(sectionStart > prompt.indexOf('## Lane'), 'the section sits after ## Lane');
      assert.ok(sectionStart < prompt.indexOf('## Your turn'), 'the section sits before ## Your turn');
      assert.ok(
        prompt.includes(
          '## Previous session log\n'
          + 'The earlier turns of this conversation ran on another CLI session; its transcript is at:\n'
          + 'C:/fake/prior-transcript.jsonl\n'
          + 'Read it only if you need the exact prior wording. Never assume its contents.\n\n'
          + '## Your turn\nhello\n',
        ),
        prompt,
      );

      // Control: a job WITHOUT the pointer keeps the frozen base skeleton (no section).
      const without = await prepareLaneDispatch({ ...withPointer, prior_session_path: undefined }, deps, noopLog);
      assert.ok(!without.prompt.includes('## Previous session log'), 'no section without the pointer');
      assert.ok(without.prompt.includes('## Lane\n\n\n## Your turn\nhello\n'), without.prompt);
    } finally {
        fx.cleanup();
    }
  });
});

// --- operator model select: the lane executor wiring (SPEC §1.10) -------------
//
// The executor CONSUMES WP-C's decision (`manualSelect` — the resolved pick)
// and WP-A's per-hop word producer; both are tested in pa. What is tested here
// is the vi-side wiring only: the raw pick map forwarded into the ask, the
// pin-path tunables/argv, the per-hop operator-select word, the chain-path
// preferredWorker (Correction 6), the resume composition, and the no-pick
// byte-identical contract.

/** The pick the test ledger carries (raw JSON-TEXT, exactly what the endpoint
 *  validated and createTask snapshotted). */
const MS_RAW_PICK = '{"cli":"pickw","model":"pickm","effort":"high"}';
const MS_PICK: ManualSelectResolved = { cli: 'pickw', model: 'pickm', effort: 'high' };

/** A decision seam stub returning a canned answer (the WP-C contract is
 *  tested in pa; here the stub stands in so the executor's CONSUMPTION of the
 *  decision is what the asserts see). */
function makeMsPa(
  decision: LaneDispatchDecision | undefined,
  over: Partial<LaneExecutorPa> = {},
  onInput?: (input: LaneDispatchInput) => void,
): LaneExecutorPa {
  return makeExecPa({
    decideLaneDispatch: (async (input: LaneDispatchInput) => {
      onInput?.(input);
      return decision;
    }) as LaneExecutorPa['decideLaneDispatch'],
    loadDispatchConfig: (async () => ({
      workers: [{ name: 'pickw' }, { name: 'other' }],
    })) as LaneExecutorPa['loadDispatchConfig'],
    // Deterministic stand-in for pa's real builder: the hop IS the command
    // line, so the argv asserts can read exactly what was handed over.
    buildHopExtraArgs: ((worker: { name: string }, hop?: { worker: string; model?: string; effort?: string }) =>
      hop === undefined || (hop.model === undefined && hop.effort === undefined)
        ? undefined
        : ['--model', hop.model ?? '', '--effort', hop.effort ?? '']) as LaneExecutorPa['buildHopExtraArgs'],
    // The REAL pa word producer (WP-A) — the seam contract under test is the
    // executor's spread, and injecting the real function keeps this test
    // honest about the shape it spreads into the env.
    operatorSelectEnv,
    ...over,
  });
}

function makeMsDeps(
  fx: Fixture,
  pa: LaneExecutorPa,
  over: Partial<LaneExecutorDeps> = {},
): LaneExecutorDeps {
  return makeExecDeps(fx, {
    pa,
    nowFn: PINNED_NOW,
    readManualSelects: async () => ({ 'vi-0123456789ab': MS_RAW_PICK }),
    ...over,
  });
}

const MS_JOB: LaneDispatch = {
  key: '0_5',
  th: 1,
  resource: 'pwa-0_5-th1',
  task_ids: ['vi-0123456789ab'],
  text: 'hello',
  q_id: 'rq-ms',
  started_at: new Date(PINNED_NOW()).toISOString(),
};

describe('operator model select: prepareLaneDispatch wiring (SPEC §1.10)', () => {
  it('MS1 (pin path): the pick governs preferredWorker, the pin-path env stamps AND the argv carries it', async () => {
    const fx = makeFixture();
    try {
      const decided: LaneDispatchInput[] = [];
      const pa = makeMsPa(
        { decision: 'rule', preferredWorker: 'pickw', manualSelect: MS_PICK, reason: 'no-block' },
        {},
        (input) => decided.push(input),
      );
      const deps = makeMsDeps(fx, pa);
      const { options } = await prepareLaneDispatch(MS_JOB, deps, noopLog);

      // The raw pick map rode the ask (WP-C's firstManualSelect input).
      assert.deepEqual(
        decided[0].manualSelects,
        { 'vi-0123456789ab': MS_RAW_PICK },
        'the raw JSON-TEXT map must reach the decideLaneDispatch input',
      );

      // Correction 6 does not apply here (no bag) but preferredWorker still
      // names the pick — the runWithFailover manual_only release and the head.
      assert.equal(options.preferredWorker, 'pickw');
      assert.equal('candidateOrder' in options, false, 'the pin path carries no chain bag');

      const getEnv = options.getEnv as (w: { name: string }) => Record<string, string>;
      const picked = getEnv({ name: 'pickw' });
      assert.equal(picked.PA_WORKER_CLI, 'pickw');
      assert.equal(picked.PA_WORKER_MODEL, 'pickm', 'the pick model rides the pin-path env ahead of topic_defaults');
      assert.equal(picked.PA_WORKER_EFFORT, 'high');
      assert.equal(picked.PA_ROUTING_OPERATOR_SELECT, 'operator', 'everything matched -> operator');

      const other = getEnv({ name: 'other' });
      assert.equal(other.PA_ROUTING_OPERATOR_SELECT, 'overridden', 'a non-picked pin-path hop reads overridden');

      // Correction 5: a stamp without argv is a provenance lie — the picked
      // hop carries the pick's model/effort on the command line, others none.
      const getExtraArgs = options.getExtraArgs as (w: { name: string }) => string[] | undefined;
      assert.deepEqual(getExtraArgs({ name: 'pickw' }), ['--model', 'pickm', '--effort', 'high']);
      assert.equal(getExtraArgs({ name: 'other' }), undefined, 'argv stays byte-identical for non-picked hops');
    } finally {
        fx.cleanup();
    }
  });

  it('MS2 (chain path): the pick rides preferredWorker (Correction 6) and the word is per-hop over the bag hops', async () => {
    const fx = makeFixture();
    try {
      const pa = makeMsPa({
        decision: 'router',
        bag: {
          candidateOrder: ['pickw', 'other'],
          hops: [{ worker: 'pickw', model: 'pickm', effort: 'high' }, { worker: 'other' }],
        },
        manualSelect: MS_PICK,
        reason: 'dispatch-live',
      });
      const deps = makeMsDeps(fx, pa);
      const { options } = await prepareLaneDispatch(MS_JOB, deps, noopLog);

      // Correction 6: the CHAIN path also sets preferredWorker = pick.cli so
      // runWithFailover's manual_only eligibility opens for the picked worker.
      assert.equal(options.preferredWorker, 'pickw');
      assert.deepEqual(options.candidateOrder, ['pickw', 'other'], 'the bag branch keeps the chain order');
      assert.equal(options.ignoreWorkerPin, true, 'the bag branch keeps its pin-escape');

      const getEnv = options.getEnv as (w: { name: string }) => Record<string, string>;
      assert.equal(getEnv({ name: 'pickw' }).PA_ROUTING_OPERATOR_SELECT, 'operator', 'the serving hop matched every pinned level');
      assert.equal(getEnv({ name: 'other' }).PA_ROUTING_OPERATOR_SELECT, 'overridden');

      const getExtraArgs = options.getExtraArgs as (w: { name: string }) => string[] | undefined;
      assert.deepEqual(getExtraArgs({ name: 'pickw' }), ['--model', 'pickm', '--effort', 'high'], 'the bag branch keeps hop args');
      assert.equal(getExtraArgs({ name: 'other' }), undefined);
    } finally {
        fx.cleanup();
    }
  });

  it('MS2b: every operator pick is exact — including a pick that resolution marked unavailable', async () => {
    const fx = makeFixture();
    try {
      const ordinaryPa = makeMsPa(
        { decision: 'rule', preferredWorker: 'pickw', manualSelect: MS_PICK, reason: 'no-block' },
        {
          loadDispatchConfig: (async () => ({
            workers: [{ name: 'pickw' }, { name: 'other' }],
          })) as LaneExecutorPa['loadDispatchConfig'],
        },
      );
      const strict = await prepareLaneDispatch(MS_JOB, makeMsDeps(fx, ordinaryPa), noopLog);
      assert.equal(strict.options.preferredWorker, 'pickw', 'the picked worker still heads the dispatch');
      assert.equal(strict.options.noFallback, true,
        'an operator pick must not silently serve the turn on another assistant');

      // The Rohit/Devin incident shape: resolution rejected the pick because
      // the worker was cooling, so decision.manualSelect is absent and the
      // chain contains only other workers. The raw pick still makes the turn
      // exact; failover must not answer it on zclaude instead.
      const unavailablePa = makeMsPa(
        {
          decision: 'router',
          bag: { candidateOrder: ['other'], hops: [{ worker: 'other' }] },
          manualSelectUnavailable: true,
          reason: 'dispatch-live',
        },
        {
          firstManualSelect,
          loadDispatchConfig: (async () => ({
            workers: [{ name: 'pickw' }, { name: 'other' }],
          })) as LaneExecutorPa['loadDispatchConfig'],
        },
      );
      const unavailable = await prepareLaneDispatch(MS_JOB, makeMsDeps(fx, unavailablePa), noopLog);
      assert.equal(unavailable.options.preferredWorker, 'pickw',
        'even an unresolved-but-configured pick still names its worker as the dispatch head');
      assert.equal(unavailable.options.noFallback, true,
        'cooling/unavailability must surface, not silently fail over');
      const getExtraArgs = unavailable.options.getExtraArgs as (w: { name: string }) => string[] | undefined;
      assert.deepEqual(getExtraArgs({ name: 'pickw' }), ['--model', 'pickm', '--effort', 'high'],
        'the raw pick still reaches the exact worker argv — never the worker default');
    } finally {
        fx.cleanup();
    }
  });

  it('MS3: the word flips to overridden when the serving model differs from the pick (all-or-nothing)', async () => {
    const fx = makeFixture();
    try {
      // The bag hop for the picked worker carries a DIFFERENT model than the
      // pick resolved — the worker honored, the model drifted.
      const pa = makeMsPa({
        decision: 'router',
        bag: {
          candidateOrder: ['pickw', 'other'],
          hops: [{ worker: 'pickw', model: 'brainm' }, { worker: 'other' }],
        },
        manualSelect: MS_PICK,
        reason: 'dispatch-live',
      });
      const deps = makeMsDeps(fx, pa);
      const { options } = await prepareLaneDispatch(MS_JOB, deps, noopLog);
      const getEnv = options.getEnv as (w: { name: string }) => Record<string, string>;
      const picked = getEnv({ name: 'pickw' });
      assert.equal(picked.PA_WORKER_MODEL, 'brainm', 'under a bag the HOP is the model authority');
      assert.equal(picked.PA_ROUTING_OPERATOR_SELECT, 'overridden', 'worker honored but model drifted -> overridden');
    } finally {
        fx.cleanup();
    }
  });

  it('MS4: the resume branch composes the pick args the same shape — resume args prepend, matching hop appends', async () => {
    const fx = makeFixture();
    try {
      const pa = makeMsPa(
        { decision: 'rule', preferredWorker: 'pickw', manualSelect: MS_PICK, reason: 'no-block' },
        {
          isLaneSessionValid: async () => true,
          laneResumeArgsFor: ((_session: unknown, worker: string) =>
            worker === 'pickw' ? ['--resume', 'sess-1'] : undefined) as LaneExecutorPa['laneResumeArgsFor'],
        },
      );
      const deps = makeMsDeps(fx, pa);
      const { prompt, options } = await prepareLaneDispatch(MS_JOB, deps, noopLog, {
        session: { session_id: 'sess-1', worker: 'pickw', started_at: new Date(PINNED_NOW()).toISOString() },
        drainedText: 'follow-up',
      });
      assert.ok(prompt.startsWith('You are continuing a conversation lane'), 'the resumed prompt served');

      const getExtraArgs = options.getExtraArgs as (w: { name: string }) => string[] | undefined;
      assert.deepEqual(
        getExtraArgs({ name: 'pickw' }),
        ['--resume', 'sess-1', '--model', 'pickm', '--effort', 'high'],
        'resume args prepend, the pin-path pick args append (last-wins)',
      );
      assert.equal(getExtraArgs({ name: 'other' }), undefined, 'a non-matching hop starts fresh');
    } finally {
        fx.cleanup();
    }
  });

  it('RD1: a renamed kilo-dialect worker resumes its own session (real pa session helpers): resumed prompt + -s args', async () => {
    const fx = makeFixture();
    const prevPaHome = process.env.PA_HOME;
    try {
      const paHomeDir = join(fx.dir, 'pa-cfg');
      mkdirSync(paHomeDir, { recursive: true });
      process.env.PA_HOME = paHomeDir;
      writeFileSync(
        join(paHomeDir, 'config.yaml'),
        `workers:\n  - name: localoc\n    command: x\n    args: ['{prompt}']\n    check: x\n    stream_dialect: kilo\n` +
          `    state_dir: ${JSON.stringify(fx.dir)}\n    state_pattern: opencode.db\n`,
      );
      const db = new Database(join(fx.dir, 'opencode.db'));
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, time_archived INTEGER)');
      db.prepare('INSERT INTO session (id, time_archived) VALUES (?, NULL)').run('ses_rd1');
      db.close();
      const session = await captureLaneSession('localoc', { success: true, output: '', exitCode: 0, sessionId: 'ses_rd1' }, 'pwa-0_5-th1');
      assert.ok(session, 'captured');
      const pa = makeMsPa(
        { decision: 'rule', preferredWorker: 'localoc', reason: 'no-block' },
        { isLaneSessionValid, laneResumeArgsFor: resumeArgsForWorker },
      );
      const { prompt, options } = await prepareLaneDispatch(MS_JOB, makeMsDeps(fx, pa), noopLog, { session, drainedText: 'follow-up' });
      assert.ok(prompt.startsWith('You are continuing a conversation lane'), prompt.slice(0, 200));
      const getExtraArgs = options.getExtraArgs as (w: { name: string }) => string[] | undefined;
      assert.deepEqual(getExtraArgs({ name: 'localoc' })?.slice(0, 2), ['-s', 'ses_rd1']);
      assert.ok(!(getExtraArgs({ name: 'other' }) ?? []).includes('-s'), 'a different worker gets no resume args');
    } finally {
      if (prevPaHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevPaHome;
      fx.cleanup();
    }
  });

  it('MS5 (no pick): the dispatch is byte-identical to the pre-seam shape', async () => {
    const fx = makeFixture();
    try {
      // The same decision WITHOUT a manualSelect — every no-pick row WP-C
      // returns. Variant (a) is the exact pre-wave surface (neither new seam
      // injected); variant (b) carries BOTH new seams with a NULL pick in the
      // ledger map.
      const decision: LaneDispatchDecision = { decision: 'rule', preferredWorker: 'pinw', reason: 'no-block' };
      const basePa = makeMsPa(decision);
      delete (basePa as Partial<LaneExecutorPa>).operatorSelectEnv;
      const oldDeps = makeMsDeps(fx, basePa, { readManualSelects: undefined });

      let sawMap: unknown = 'never-called';
      const newPa = makeMsPa(decision, {}, (input) => { sawMap = input.manualSelects; });
      const newDeps = makeMsDeps(fx, newPa, {
        readManualSelects: async () => ({ 'vi-0123456789ab': null }),
      });

      const a = await prepareLaneDispatch(MS_JOB, oldDeps, noopLog);
      const b = await prepareLaneDispatch(MS_JOB, newDeps, noopLog);

      assert.notEqual(sawMap, 'never-called', 'the seam ran even for a NULL pick');
      assert.deepEqual(sawMap, { 'vi-0123456789ab': null }, 'the raw map still rode the ask');
      assertOptionsEquivalent(a.options, b.options);
      assert.equal(a.prompt, b.prompt, 'the prompt is byte-identical');
    } finally {
        fx.cleanup();
    }
  });

  // prompt-model-steering WP2 (2026-12-06): the executor must SUPPLY the
  // ledger created_at clock to the ask (the MS-FS10 pa-side seam proves
  // decideLaneDispatch CONSUMES taskCreatedAt; these prove the vi CALLER
  // feeds it), and the per-hop stamp carries the governing RAW envelope
  // ('unavailable') plus the bare-pick model-source word.
  it('MS-FS10: the executor supplies taskCreatedAt to the ask, from the readTaskCreatedAt seam', async () => {
    const fx = makeFixture();
    try {
      const CLOCK = { 'vi-0123456789ab': '2026-12-06T10:00:00.000Z' };
      const decided: LaneDispatchInput[] = [];
      const pa = makeMsPa(
        { decision: 'rule', preferredWorker: 'pickw', manualSelect: MS_PICK, reason: 'no-block' },
        {},
        (input) => decided.push(input),
      );
      const deps = makeMsDeps(fx, pa, {
        readTaskCreatedAt: async () => CLOCK,
      });
      await prepareLaneDispatch(MS_JOB, deps, noopLog);
      assert.deepEqual(
        decided[0].taskCreatedAt,
        CLOCK,
        'the ledger clock map must ride the decideLaneDispatch input (the live-wiring line for WP1 fold governance)',
      );

      // Absent seam: the input carries NO taskCreatedAt key — the ask falls
      // back to the position heuristic, byte-identical to the pre-WP2 shape.
      const withoutClock: LaneDispatchInput[] = [];
      const pa2 = makeMsPa(
        { decision: 'rule', preferredWorker: 'pickw', manualSelect: MS_PICK, reason: 'no-block' },
        {},
        (input) => withoutClock.push(input),
      );
      await prepareLaneDispatch(MS_JOB, makeMsDeps(fx, pa2), noopLog);
      assert.equal('taskCreatedAt' in withoutClock[0], false, 'no clock seam ⇒ no taskCreatedAt key');
      assert.deepEqual(withoutClock[0].manualSelects, { 'vi-0123456789ab': MS_RAW_PICK });

      // A throwing read is fail-open (same posture as readManualSelects):
      // the ask still runs, clock-less.
      const threw: LaneDispatchInput[] = [];
      const pa3 = makeMsPa(
        { decision: 'rule', preferredWorker: 'pickw', manualSelect: MS_PICK, reason: 'no-block' },
        {},
        (input) => threw.push(input),
      );
      await prepareLaneDispatch(MS_JOB, makeMsDeps(fx, pa3, {
        readTaskCreatedAt: async () => { throw new Error('ledger closed'); },
      }), noopLog);
      assert.equal('taskCreatedAt' in threw[0], false, 'a throwing clock read degrades to clock-less');
    } finally {
        fx.cleanup();
    }
  });

  it('MS-FS11: the stamp carries the governing RAW envelope — unavailable on an unresolved pick, no key on Auto', async () => {
    const fx = makeFixture();
    try {
      // A parseable pick exists on the task but the decision carried NO
      // resolved manualSelect (resolveManualSelect failed — ban/bench/
      // prefs-disabled): the honest word is 'unavailable', not silence.
      const pa = makeMsPa(
        { decision: 'floor', reason: 'no-block' },
        { firstManualSelect },
      );
      const deps = makeMsDeps(fx, pa);
      const { options } = await prepareLaneDispatch(MS_JOB, deps, noopLog);
      const getEnv = options.getEnv as (w: { name: string }) => Record<string, string>;
      assert.equal(
        getEnv({ name: 'pickw' }).PA_ROUTING_OPERATOR_SELECT,
        'unavailable',
        'a parseable pick that did not resolve stamps unavailable',
      );
      assert.equal(getEnv({ name: 'other' }).PA_ROUTING_OPERATOR_SELECT, 'unavailable');
      assert.equal('PA_ROUTING_MODEL_SOURCE' in getEnv({ name: 'pickw' }), false,
        'no model-source word without a resolved pick');

      // Control: no parseable pick at all (NULL map) ⇒ no key at all — the
      // Auto silence is byte-identical to the pre-wave shape.
      const paAuto = makeMsPa({ decision: 'floor', reason: 'no-block' }, { firstManualSelect });
      const depsAuto = makeMsDeps(fx, paAuto, {
        readManualSelects: async () => ({ 'vi-0123456789ab': null }),
      });
      const auto = await prepareLaneDispatch(MS_JOB, depsAuto, noopLog);
      const autoEnv = (auto.options.getEnv as (w: { name: string }) => Record<string, string>)({ name: 'pickw' });
      assert.equal('PA_ROUTING_OPERATOR_SELECT' in autoEnv, false, 'Auto stays silent');
    } finally {
        fx.cleanup();
    }
  });

  it('MS-FS12: the bare-pick model-source word rides only bare picks (named pick ⇒ no source key)', async () => {
    const fx = makeFixture();
    try {
      // BARE pick (the governing envelope names no model): the resolved pick
      // carries modelSource (WP1's default-fill) and the word stamps WHY.
      const bareRaw = '{"cli":"pickw"}';
      const pa = makeMsPa(
        {
          decision: 'router',
          bag: { candidateOrder: ['pickw', 'other'], hops: [{ worker: 'pickw', model: 'fillm' }, { worker: 'other' }] },
          manualSelect: { cli: 'pickw', model: 'fillm', modelSource: 'worker-default' },
          reason: 'dispatch-live',
        },
        { firstManualSelect, modelSourceEnv },
      );
      const deps = makeMsDeps(fx, pa, {
        readManualSelects: async () => ({ 'vi-0123456789ab': bareRaw }),
      });
      const { options } = await prepareLaneDispatch(MS_JOB, deps, noopLog);
      const getEnv = options.getEnv as (w: { name: string }) => Record<string, string>;
      assert.equal(getEnv({ name: 'pickw' }).PA_ROUTING_MODEL_SOURCE, 'worker-default');
      assert.equal(getEnv({ name: 'pickw' }).PA_ROUTING_OPERATOR_SELECT, 'operator',
        'a default-filled model is not a pin — the worker honored the pick');

      // NAMED pick (the envelope carries model): no source key — the model is
      // its own source, covered by the operator-select word.
      const paNamed = makeMsPa(
        {
          decision: 'router',
          bag: { candidateOrder: ['pickw', 'other'], hops: [{ worker: 'pickw', model: 'pickm' }, { worker: 'other' }] },
          manualSelect: MS_PICK,
          reason: 'dispatch-live',
        },
        { firstManualSelect, modelSourceEnv },
      );
      const depsNamed = makeMsDeps(fx, paNamed);
      const named = await prepareLaneDispatch(MS_JOB, depsNamed, noopLog);
      const namedEnv = (named.options.getEnv as (w: { name: string }) => Record<string, string>)({ name: 'pickw' });
      assert.equal('PA_ROUTING_MODEL_SOURCE' in namedEnv, false, 'a named pick has no model source to stamp');

      // Absent seam: no key ever — byte-identical even on a bare pick.
      const paNoSeam = makeMsPa(
        {
          decision: 'router',
          bag: { candidateOrder: ['pickw'], hops: [{ worker: 'pickw', model: 'fillm' }] },
          manualSelect: { cli: 'pickw', model: 'fillm', modelSource: 'worker-default' },
          reason: 'dispatch-live',
        },
        { firstManualSelect },
      );
      const depsNoSeam = makeMsDeps(fx, paNoSeam, {
        readManualSelects: async () => ({ 'vi-0123456789ab': bareRaw }),
      });
      const noSeam = await prepareLaneDispatch(MS_JOB, depsNoSeam, noopLog);
      const noSeamEnv = (noSeam.options.getEnv as (w: { name: string }) => Record<string, string>)({ name: 'pickw' });
      assert.equal('PA_ROUTING_MODEL_SOURCE' in noSeamEnv, false, 'absent modelSourceEnv seam ⇒ no key');
    } finally {
        fx.cleanup();
    }
  });

  it('MS-UNAV1 (item 1 + follow-up, 2026-12-07): the marker loses to a SERVED pick — a hop that IS the pick\'s worker reads honored, another hop reads "unavailable"', async () => {
    const fx = makeFixture();
    try {
      // The pick resolved (manualSelect carried — the pin-path tunables and
      // argv are UNCHANGED) and the decision's consult found the picked
      // worker unavailable. But the marker is DECISION-time truth: a cooldown
      // expiring before the cascade attempt makes the pick's worker
      // legitimately SERVED — that hop must prefer the honor comparison
      // (actual == pick ⇒ 'operator'). The marker only wins on a hop that is
      // NOT the pick's worker ('unavailable' — last-event-wins lands that
      // hop's word when the pick really was skipped).
      const pa = makeMsPa({
        decision: 'rule',
        preferredWorker: 'pickw',
        manualSelect: MS_PICK,
        manualSelectUnavailable: true,
        reason: 'no-block',
      } as LaneDispatchDecision, { firstManualSelect });
      const deps = makeMsDeps(fx, pa);
      const { options } = await prepareLaneDispatch(MS_JOB, deps, noopLog);

      // Behavior is byte-identical: the pick still governs preferredWorker,
      // the pin-path env model/effort, and the argv.
      assert.equal(options.preferredWorker, 'pickw');
      const getExtraArgs = options.getExtraArgs as (w: { name: string }) => string[] | undefined;
      assert.deepEqual(getExtraArgs({ name: 'pickw' }), ['--model', 'pickm', '--effort', 'high']);

      const getEnv = options.getEnv as (w: { name: string }) => Record<string, string>;
      assert.equal(getEnv({ name: 'pickw' }).PA_ROUTING_OPERATOR_SELECT, 'operator',
        'the hop that IS the pick\'s worker prefers the honor comparison over the stale marker');
      assert.equal(getEnv({ name: 'other' }).PA_ROUTING_OPERATOR_SELECT, 'unavailable',
        'a hop that is NOT the pick\'s worker reads the marker\'s why-not');
    } finally {
        fx.cleanup();
    }
  });

  it('MS-UNAV2 (item 1 + follow-up, 2026-12-07): the bare-pick model-source word rides the pick\'s OWN hop only', async () => {
    const fx = makeFixture();
    try {
      // Bare pick (modelSource set) + unavailable marker: on a hop that IS
      // the pick's worker the fill governed — the source word is truthful
      // there (and the honor comparison stamps 'operator'); on the OTHER hop
      // the fill never governed — the word is silenced and the marker's
      // 'unavailable' wins.
      const pa = makeMsPa(
        {
          decision: 'router',
          bag: { candidateOrder: ['pickw', 'other'], hops: [{ worker: 'pickw', model: 'fillm' }, { worker: 'other' }] },
          manualSelect: { cli: 'pickw', model: 'fillm', modelSource: 'worker-default' },
          manualSelectUnavailable: true,
          reason: 'dispatch-live',
        } as LaneDispatchDecision,
        { firstManualSelect, modelSourceEnv },
      );
      const deps = makeMsDeps(fx, pa, {
        readManualSelects: async () => ({ 'vi-0123456789ab': '{"cli":"pickw"}' }),
      });
      const { options } = await prepareLaneDispatch(MS_JOB, deps, noopLog);
      const getEnv = options.getEnv as (w: { name: string }) => Record<string, string>;
      assert.equal(getEnv({ name: 'pickw' }).PA_ROUTING_MODEL_SOURCE, 'worker-default',
        'the fill governed the pick\'s own hop — the source word is truthful there');
      assert.equal(getEnv({ name: 'pickw' }).PA_ROUTING_OPERATOR_SELECT, 'operator',
        'the served pick stamps honored on its own hop');
      assert.equal(getEnv({ name: 'other' }).PA_ROUTING_OPERATOR_SELECT, 'unavailable');
      assert.equal('PA_ROUTING_MODEL_SOURCE' in getEnv({ name: 'other' }), false,
        'the fill never governed the other hop — no source word there');
    } finally {
        fx.cleanup();
    }
  });
});

/** Byte-identical proof for the options object: key sets must match, scalars
 *  must deep-equal, and every closure must return the same output for the
 *  same worker inputs (deepEqual compares functions by reference, so the
 *  closures are compared by their behavior). `contextId` is exempt — a fresh
 *  randomUUID is minted per dispatch by design, in both shapes. */
function assertOptionsEquivalent(a: Record<string, unknown>, b: Record<string, unknown>): void {
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), 'the option-key sets must match exactly');
  for (const k of Object.keys(a)) {
    const va = a[k];
    const vb = b[k];
    if (k === 'contextId') {
      assert.ok(String(va).startsWith('pwa-lane-') && String(vb).startsWith('pwa-lane-'), 'both contextIds are lane-minted');
      continue;
    }
    if (typeof va === 'function') {
      assert.equal(typeof vb, 'function', `key ${k} must be a function on both sides`);
      const fa = va as (w: unknown) => unknown;
      const fb = vb as (w: unknown) => unknown;
      for (const w of [{ name: 'pickw' }, { name: 'other' }]) {
        const ra = fa(w);
        const rb = fb(w);
        if (typeof ra === 'string') assert.equal(ra, rb, `key ${k}(${w.name}) must match`);
        else assert.deepEqual(ra, rb, `key ${k}(${w.name}) must match`);
      }
    } else {
      assert.deepEqual(va, vb, `key ${k} must match`);
    }
  }
}
