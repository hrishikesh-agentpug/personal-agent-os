// thread-brain-turn contract — the hidden brain turn's carrier pins
// (profiles wave Phase-3, WP-01; SPEC D-A'; dispatch-seam retarget 2026-11-17).
//
// The person-attribution carrier is the contract doc +
// pa/scripts/lane_persons.py resolved INSIDE the turn — never a stamped
// prompt block. The first WP-01 dispatch proved the stamped block can never
// enqueue: validateTaskPrompt (topic-tasks.ts:105-119) rejects any [\r\n]
// and any prompt >500 chars, and BRAIN_TASK_PROMPT alone is ~425.
//
// T1/T2/T3 exercise the REAL store path — appendTask/listTasks/
// validateTaskPrompt themselves against a temp PA_HOME, never an injected
// appendTaskFn (brief rule 7: injected seams are for side-inputs, never the
// thing under test).
//
// T4 (2026-11-17 retarget) pins the LANDED dispatch seam: the topic-task
// carrier is retired (its only drainer died with the bot), the trigger now
// dispatches through lib/thread-brain-dispatch.ts, and the verbatim prompt
// reaches the turn as buildBrainTurnPrompt output — never a stamped block.
// The job-side pin uses the SAME injected seam WP-B's job suite uses
// (dispatchBrainTurnFn), so the two pins cannot drift.

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  runThreadBrainTurns,
  EVERY_MS,
  _resetRetryGuardForTest,
  type ThreadBrainTurnsDeps,
} from '../src/lib/maintenance/jobs/thread-brain-turns.js';
import {
  dispatchBrainTurn,
  buildBrainTurnPrompt,
  buildBriefingSection,
  type BrainTurnInput,
  type BrainTurnOutcome,
} from '../src/lib/thread-brain-dispatch.js';
import {
  BRAIN_TASK_TITLE,
  BRAIN_TASK_PROMPT,
  appendTask,
  listTasks,
  validateTaskPrompt,
} from '../src/lib/topic-tasks.js';
import { walkUpToRepoRoot } from '../src/lib/git-root.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

let dir: string;

/** Fixed pass clock — every fixture turn is hours behind it, so a quietMsFn
 *  of 0 (T4) or the default 15 min never gates an eligible lane. */
const NOW = Date.parse('2026-11-15T12:00:00Z');

function makeCtx(): MaintenanceJobContext {
  return { now: NOW, everyMs: EVERY_MS };
}

/** The topic-brain stamp, first line — the same grammar topic_brains.py
 *  writes and the job's parseBrainStamp reads. */
function stampFirstLine(covers: string): string {
  return `<!-- topic-brain: consolidated=${covers} covers=${covers} -->\n# Fixture lane\n\nFixture body.\n`;
}

/** A lane-keyed brain dir: the topic-brains dir IS the full key (`0_<seq>`). */
async function seedLaneBrain(key: string, covers: string): Promise<void> {
  const brainDir = join(dir, 'topic-brains', key);
  await mkdir(brainDir, { recursive: true });
  await writeFile(join(brainDir, 'BRAIN.md'), stampFirstLine(covers), 'utf8');
}

/** A lane store file exactly as the vi server's thread store persists it:
 *  one JSON object keyed by record id; each record carries `updatedAt`. */
async function seedLaneStore(key: string, records: Array<{ id: string; updatedAt: string }>): Promise<void> {
  const storeDir = join(dir, 'voice-inbox', 'lane-threads');
  await mkdir(storeDir, { recursive: true });
  const obj: Record<string, unknown> = {};
  for (const r of records) {
    obj[r.id] = {
      id: r.id,
      n: 1,
      title: 'Fixture turn',
      goal: 'x',
      status: 'done',
      createdAt: r.updatedAt,
      updatedAt: r.updatedAt,
      workdir: join(dir, 'topic-brains', key),
      runSeq: 1,
      attempts: 0,
      pendingInput: [],
    };
  }
  await writeFile(join(storeDir, `${key}.json`), JSON.stringify(obj), 'utf8');
}

beforeEach(async () => {
  // The retry-cap guard is module-level — wipe it so no other suite's
  // enqueues (or this file's own) leak into a call-count assertion.
  _resetRetryGuardForTest();
  dir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(dir);
});

describe('thread-brain-turn carrier contract (profiles WP-01, D-A\')', () => {
  it('T1: the fixed BRAIN_TASK_PROMPT stays contract-legal — valid and under the 500-char cap', () => {
    const check = validateTaskPrompt(BRAIN_TASK_PROMPT);
    assert.equal(check.ok, true, `the carrier prompt must validate, got ${JSON.stringify(check)}`);
    // Anti-bloat pin: the prompt must keep headroom — the cap is 500
    // (TOPIC_TASK_MAX_PROMPT_CHARS, private to topic-tasks.ts).
    assert.ok(BRAIN_TASK_PROMPT.length < 500, `prompt is ${BRAIN_TASK_PROMPT.length} chars — over the 500-char contract`);
  });

  it('T2: the dead carrier stays dead — a stamped multi-line block can never enqueue', () => {
    // The WP-01-REPORT defect: BRAIN_TASK_PROMPT + '\n\n' + the mandated
    // '## People in this lane' block was the old D-A carrier — it fails
    // validateTaskPrompt on the single-line rule before length is even
    // reached. Any future re-attempt to stamp a multi-line block turns this
    // red at the REAL validator.
    const stamped =
      BRAIN_TASK_PROMPT +
      '\n\n' +
      '## People in this lane\n- Vikram (operator)\n- A member (member)';
    const check = validateTaskPrompt(stamped);
    assert.equal(check.ok, false, `a multi-line stamped prompt must be rejected, got ${JSON.stringify(check)}`);
    if (!check.ok) {
      assert.match(check.error, /single line/);
    }
  });

  it('T3: real-path enqueue — appendTask persists the brain task and dedupes on content hash', async () => {
    const first = await appendTask(0, 9, {
      kind: 'brain',
      title: BRAIN_TASK_TITLE,
      prompt: BRAIN_TASK_PROMPT,
      createdBy: 'cli',
    });
    assert.equal(first.deduped, false, `first enqueue must write, got ${JSON.stringify(first)}`);

    const tasks = await listTasks(0, 9);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].prompt, BRAIN_TASK_PROMPT, 'the stored prompt must be byte-equal to the constant');
    assert.equal(tasks[0].kind, 'brain');
    assert.equal(tasks[0].title, BRAIN_TASK_TITLE);

    const second = await appendTask(0, 9, {
      kind: 'brain',
      title: BRAIN_TASK_TITLE,
      prompt: BRAIN_TASK_PROMPT,
      createdBy: 'cli',
    });
    assert.equal(second.deduped, true, 'an identical enqueue dedupes on the content hash');
    assert.equal((await listTasks(0, 9)).length, 1, 'the deduped append writes nothing');
  });

  it('T4: the landed dispatch seam — the verbatim prompt rides buildBrainTurnPrompt and the job hands candidates to the dispatch dep, never the carrier', async () => {
    // Stale lane brain + two old lane turns: the lane arm (0_9 matches
    // LANE_KEY_RE) is the only candidate source; quietMsFn 0 makes the old
    // turns eligible. The injected seam is the SAME one WP-B's job suite
    // uses (dispatchBrainTurnFn), so this pin and that suite cannot drift.
    await seedLaneBrain('0_9', '2026-11-01T00:00:00.000Z');
    await seedLaneStore('0_9', [
      { id: 't-1', updatedAt: '2026-11-15T08:00:00.000Z' },
      { id: 't-2', updatedAt: '2026-11-15T09:00:00.000Z' },
    ]);

    // (1) the job DISPATCHES (not enqueues) exactly one candidate, carrying
    // the funnel's pick: key, the newest turn's timestamp, the covers stamp.
    const calls: BrainTurnInput[] = [];
    const deps = {
      quietMsFn: async () => 0,
      nowFn: () => new Date(NOW),
      dispatchBrainTurnFn: async (input: BrainTurnInput): Promise<BrainTurnOutcome> => {
        calls.push(input);
        return { key: input.key, mode: 'fresh', ok: true, coversBeforeMs: input.coversMs };
      },
    } as unknown as ThreadBrainTurnsDeps;
    const res = await runThreadBrainTurns(makeCtx(), deps);

    assert.equal(calls.length, 1, `expected one dispatch candidate, got ${JSON.stringify(calls)}`);
    assert.equal(calls[0].key, '0_9');
    assert.equal(calls[0].turnTsMs, Date.parse('2026-11-15T09:00:00.000Z'));
    assert.equal(calls[0].coversMs, Date.parse('2026-11-01T00:00:00.000Z'));
    assert.equal(res.detail?.items, 1, `expected one dispatch, got ${JSON.stringify(res.detail)}`);

    // (2) the carrier stays dead: no topic-task store file may exist for
    // this lane after the pass (the real store functions ran — nothing
    // intercepted a write, there was simply nothing to write).
    const storePath = join(dir, 'topic-tasks', '0_9.json');
    let carrier = 'present';
    try {
      await readFile(storePath, 'utf8');
    } catch {
      carrier = 'absent';
    }
    assert.equal(carrier, 'absent', 'the retired topic-task carrier must never gain a brain record');

    // (3) the verbatim prompt rides the dispatch — the executor assembles it
    // through buildBrainTurnPrompt: the bare constant when the briefing
    // window is empty, constant + '\n\n' + briefing otherwise. Nothing is
    // ever stamped in between (the person-aware carrier is the contract doc
    // + lane_persons.py at execution time, never prompt text).
    assert.equal(
      buildBrainTurnPrompt(''),
      BRAIN_TASK_PROMPT,
      'the bare dispatched prompt must be the byte-identical constant',
    );
    const laneRaw = await readFile(join(dir, 'voice-inbox', 'lane-threads', '0_9.json'), 'utf8');
    const records = Object.values(JSON.parse(laneRaw) as Record<string, object>) as Array<
      Record<string, unknown>
    >;
    const briefing = buildBriefingSection(records, Date.parse('2026-11-01T00:00:00.000Z'));
    const prompt = buildBrainTurnPrompt(briefing);
    assert.ok(
      prompt.startsWith(BRAIN_TASK_PROMPT),
      'the dispatched prompt must START with the verbatim constant',
    );
    assert.match(
      briefing,
      /^## Turns to consolidate \(since covers=2026-11-01T00:00:00\.000Z\)/,
      'the fresh arm must name the since-covers window',
    );

    // (4) end to end through the REAL executor (every dep injected, zero
    // real dispatch): the prompt handed to the failover dispatch IS that
    // assembly, byte-for-byte.
    let dispatchedPrompt: string | undefined;
    const outcome = await dispatchBrainTurn(
      {
        key: '0_9',
        turnTsMs: Date.parse('2026-11-15T09:00:00.000Z'),
        coversMs: Date.parse('2026-11-01T00:00:00.000Z'),
      },
      {
        laneSessionValidFn: async () => false,
        loadSecretsFn: async () => ({}),
        acquireLockFn: async () => true,
        releaseLockFn: async () => {},
        appendTrailFn: async () => {},
        runWithFailoverFn: async (p) => {
          dispatchedPrompt = p;
          return { result: { success: true, output: 'covers=2026-11-15T09:00:00.000Z', exitCode: 0 }, worker: 'claude' };
        },
      },
    );
    assert.equal(outcome.mode, 'fresh', 'a fixture with no captured session must run the fresh arm');
    assert.equal(
      dispatchedPrompt,
      prompt,
      'the executor must dispatch buildBrainTurnPrompt output byte-for-byte',
    );
  });

  it('T5: the contract doc carries the person-aware consolidation section (RED until edit 3 lands)', async () => {
    // The doc lives at the repo root's pa/docs — resolved like the
    // production BRAIN_CONTRACT_DOC seam (walkUpToRepoRoot from this
    // module's own location, never process.cwd()).
    const docPath = join(walkUpToRepoRoot(__dirname), 'pa', 'docs', 'thread-brain-turn-contract.md');
    const content = await readFile(docPath, 'utf8');

    assert.ok(
      content.includes('## Person-aware consolidation'),
      'the contract doc must carry the "## Person-aware consolidation" section',
    );
    assert.ok(
      content.includes('lane_persons.py'),
      'the section must instruct the turn to run pa/scripts/lane_persons.py',
    );
    assert.ok(
      content.includes("NEVER enter the operator's memory directory"),
      'the member-class write-set wall must be stated verbatim',
    );
    assert.ok(content.includes('profile.json'), 'the operator-attributed store list must name profile.json');
    assert.ok(content.includes('role'), 'the section must carry the person role vocabulary');
  });

  it('T6: the member-lane write set is in the contract (WP-4 Edits A-C) and the full-sharing lever is gone', async () => {
    const docPath = join(walkUpToRepoRoot(__dirname), 'pa', 'docs', 'thread-brain-turn-contract.md');
    const content = await readFile(docPath, 'utf8');

    // Edit A — the member lane replaces steps 2/3 with one step into her own
    // space, and never runs the operator person classifier.
    assert.ok(content.includes('PA_MEMBER_SPACE_DIR'), 'the member-lane step must name PA_MEMBER_SPACE_DIR');
    assert.ok(content.includes('In a member lane'), 'the member-lane replacement step must be stated ("In a member lane")');
    assert.ok(content.includes('does not run `lane_persons.py`'), '(C30) a member lane must skip lane_persons.py');
    // Edit B — member facts reach only BRAIN.md + her own notes folder.
    assert.ok(content.includes('PA_MEMBER_SPACE_DIR'), 'the member write set must name her own notes folder');
    // Edit C — the shared notes are operator-published only.
    assert.ok(content.includes('The Ecosystem KB is operator-only.'), 'the shared-notes wall must be stated verbatim');
    // The reversal lever this wave retires: no "D5 full sharing" anywhere.
    assert.ok(
      !content.includes('D5 full sharing'),
      'the full-sharing consolidation lever must be gone from the contract (Edit C)',
    );
    // The T5 pins survive the edits: the operator class write set is intact.
    assert.ok(content.includes('## Person-aware consolidation'));
    assert.ok(content.includes("NEVER enter the operator's memory directory"));
    assert.ok(content.includes('profile.json'));
  });
});
