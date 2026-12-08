/**
 * WP2c CONTRACT, vi side (2026-12-07) — moved here from projects/voice-inbox/CLAUDE.md to stay inside its size budget.
 * **Captured-session resumes consult worker availability (WP2c, 2026-12-07)**: the resume premise gate in `lane-executor.ts` drops every lineage session whose OWN worker carries an active bench (`workerCoolingDown` seam, pa's `isWorkerCoolingDown`) from `validSessions` — the resume-args attach set ONLY; the entry stays in `listed` (the fork prompt's reading list).
 * * Effect: a benched worker's session is never resumed; the dispatch forks fresh (prior result + session list) and the fresh-dispatch routing picks a healthy hop.
 * * Byte-identical whenever no bench exists; a thrown check fail-opens to resume (a store fault INSIDE the seam reads cooling — the seam's own posture, same as the fresh path).
 * * The seam is a PaSurface whitelist line ASSERTED by `channel-engine-pa-surface.test.ts` (the AI-431 dead-seam trap — a whitelist miss ships resumes availability-blind behind green harnesses).
 * * `lane-resume-cooling.test.ts` is the red-first gate: RC1 fails if the exclusion is disarmed.
 * * The pa-side decide-time twin (`conversation-continuation.ts` 'worker-cooling' spawn) covers the wake before the executor ever runs.
 * * **COVERED CONTRACT (all three vi resume arms; verifier F1 2026-12-07)**: restart adoption's successor record carries no `session`, so the attach gate cannot see it — `redispatchLaneRecord` therefore consults the SAME seam at the composition source: a benched captured worker forks the successor to the FRESH goal (no `composeResumeGoal` child-session `--resume` pointer) and drops the `worker` pin; byte-identical with no bench (`restart-adoption-cooling.test.ts` RA-C1/RA-C2 is its red-first gate).
 * * The outcome log line (F3) names the skipped sessions and the TRUTH (sibling attached vs forked) — never claim "forks fresh" when a sibling kept the resumed prompt.
 * * Residual (verifier, 2026-12-07): these gates bind every COMPOSITION path going forward — a goal text already composed with a resume pointer before the fix replays that stale instruction when it next runs.
 */

/**
 * WP2c (operator-observed 2026-12-07, incident: a 7-day-window claude bench
 * kept being re-driven by captured-session resumes) — the lane executor's
 * resume premise gate must consult the captured run's worker AVAILABILITY.
 *
 *   RC1  a captured claude session whose worker is actively benched is never
 *        RESUMED: the dispatch forks to the fresh prompt (the honest floor:
 *        prior result + the session list), and no `--resume` args reach any
 *        hop — the fresh-dispatch routing (which honors benches) picks the
 *        worker. RED-FIRST: against the pre-fix code the same fixture attached
 *        the session unconditionally (resumed prompt + `--resume` args).
 *   RC2  byte-identity guard: with NO cooldown the very same fixture still
 *        resumes (resumed prompt, `--resume <id>` leading the claude hop's
 *        args) — the fix must change nothing when no bench exists.
 *
 * The cooldown is REAL producer output: `recordRateLimit` writes the live
 * shape into a temp PA_HOME and the REAL `isWorkerCoolingDown` (the seam
 * runWithFailover's eligibility already uses) reads it back. Session validity
 * is the REAL session-resume module against a REAL claude session file. No
 * worker subprocess runs: `prepareLaneDispatch` is consumed up to its
 * prompt+options boundary, which IS the resume decision point.
 *
 * Hermeticity: temp PA_HOME per case; synthetic lane key + session id; the
 * rate-limit cache is cleared between cases (module-level).
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareLaneDispatch, type LaneDispatch, type LaneExecutorDeps, type LaneExecutorPa, type LaneResume } from '../lane-executor.js';
import type { PaSurface } from '../channel-engine.js';

const sessionResume = await import('../../../../pa/dist/src/lib/lane-engine/session-resume.js');
const rateLimits = await import('../../../../pa/dist/src/rate-limits.js');

const LANE = '0_5';
const TASK = 'vi-00000000000c';
const ISO = '2026-12-07T09:00:00.000Z';
const SESSION_ID = '11111111-2222-3333-4444-555555555555';

let dir = '';
let restoreEnv: (() => void) | undefined;

function pinHome(): void {
  dir = mkdtempSync(join(tmpdir(), 'vi-lane-resume-cooling-'));
  const prev = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  restoreEnv = () => {
    if (prev === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = prev;
  };
  rateLimits.clearRateLimitCache();
}

afterEach(async () => {
  rateLimits.clearRateLimitCache();
  restoreEnv?.();
  restoreEnv = undefined;
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

/** The captured claude session, valid on disk (the 24 h TTL reads Date.now()). */
function writeClaudeSession(): void {
  const workdir = join(dir, 'topic-brains', LANE);
  const p = sessionResume.claudeSessionPath(SESSION_ID, workdir);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, '{}\n', 'utf8');
}

function resumeFixture(over: Partial<LaneResume> = {}): LaneResume {
  return {
    session: { session_id: SESSION_ID, worker: 'claude', started_at: new Date().toISOString() },
    drainedText: 'and the follow-up?',
    lastResult: 'the turn-1 answer',
    ...over,
  };
}

function makeSurface(): LaneExecutorPa {
  // The REAL availability seam + REAL resume machinery; everything else is the
  // minimal stub. Pre-fix, `workerCoolingDown` is passed but never READ —
  // which is exactly the defect RC1 pins.
  const base = {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'claude' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set<string>(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: () => [] as string[],
    PWA_WORKER_RULES: 'rules',
    isLaneSessionValid: sessionResume.isLaneSessionValid,
    laneResumeArgsFor: sessionResume.resumeArgsForWorker,
    laneSessionTranscriptPath: sessionResume.laneSessionTranscriptPath,
    workerCoolingDown: rateLimits.isWorkerCoolingDown,
  };
  return base as unknown as LaneExecutorPa;
}

async function prepare(resume: LaneResume): Promise<{ prompt: string; options: Record<string, unknown>; logs: string[] }> {
  const logs: string[] = [];
  const deps: LaneExecutorDeps = {
    pa: makeSurface(),
    paHomeDir: dir,
    voiceInboxDir: join(dir, 'voice-inbox'),
    logFn: (level, msg) => logs.push(`${level}: ${msg}`),
  };
  const job: LaneDispatch = {
    key: LANE,
    th: 2,
    resource: `pwa-${LANE}-th2`,
    task_ids: [TASK],
    text: 'and the follow-up?',
    q_id: 'q-1',
    started_at: ISO,
    queued_ts: ISO,
    resume: 'resume',
  };
  const out = await prepareLaneDispatch(job, deps, (level, msg) => logs.push(`${level}: ${msg}`), resume);
  return { ...out, logs };
}

async function seedClaudeBench(minutes: number): Promise<void> {
  await rateLimits.recordRateLimit('claude', minutes, '[usage-limit-session] test fixture — active bench', 'usage-limit-session');
}

const CLAUDE_WORKER = { name: 'claude' } as never;

describe('lane resume consults worker availability (WP2c)', () => {
  it('RC1: an actively benched claude worker is never resumed — the dispatch forks fresh, no --resume args', async () => {
    pinHome();
    writeClaudeSession();
    await seedClaudeBench(60);
    assert.equal(await rateLimits.isWorkerCoolingDown('claude'), true, 'fixture sanity: the bench is active');

    const { prompt, options, logs } = await prepare(resumeFixture());

    // The FORK prompt (fresh dispatch carrying the honest floor), never the
    // resumed continuation.
    assert.ok(prompt.includes('## Prior result'), 'the cooled worker\'s turn must fork to the fresh prompt with the prior result');
    assert.ok(!prompt.includes('You are continuing a conversation lane'), 'the resumed continuation prompt must not be built');
    // No resume args reach any hop: the getExtraArgs closure itself is absent
    // (validSessions empty ⇒ the attach block never mounts).
    const extra = (options.getExtraArgs as ((w: never) => string[] | undefined) | undefined);
    const args = extra !== undefined ? extra(CLAUDE_WORKER) : undefined;
    assert.ok(
      args === undefined || !args.includes('--resume'),
      `no --resume args may ride the benched worker's hop, got ${JSON.stringify(args)}`,
    );
    // F3: the outcome line is TRUE — the skip is named, and with no resumable
    // sibling the fork is what actually happened.
    const outcome = logs.find((l) => l.includes('resume attach skipped'));
    assert.ok(outcome !== undefined, `the skip outcome line is logged, got: ${JSON.stringify(logs)}`);
    assert.ok(outcome.includes(`claude session ${SESSION_ID}`), 'the skipped session is named');
    assert.ok(outcome.includes('no resumable sibling stays, the turn forks to the fresh prompt'), 'the fork claim matches the actual fork');
  });

  it('RC2 (byte-identity guard): with no cooldown the same fixture still resumes', async () => {
    pinHome();
    writeClaudeSession();
    assert.equal(await rateLimits.isWorkerCoolingDown('claude'), false, 'fixture sanity: no bench');

    const { prompt, options } = await prepare(resumeFixture());

    assert.ok(prompt.includes('You are continuing a conversation lane'), 'the resumed prompt is built when the worker is available');
    assert.ok(!prompt.includes('## Prior result'), 'the fork floor is not injected');
    const extra = options.getExtraArgs as ((w: never) => string[] | undefined) | undefined;
    assert.ok(typeof extra === 'function', 'the resume-args closure mounts');
    const args = extra(CLAUDE_WORKER);
    assert.ok(args !== undefined && args[0] === '--resume' && args[1] === SESSION_ID, `the claude hop resumes its own session, got ${JSON.stringify(args)}`);
  });

  it('RC3 (F3): a benched head over a HEALTHY sibling lineage keeps the resumed prompt with the sibling attached, and says so', async () => {
    pinHome();
    const SIBLING_SESSION = '99999999-8888-7777-6666-555555555555';
    await seedClaudeBench(60);
    writeClaudeSession();
    // zclaude is claude-family: the SAME transcript path serves its session file.
    const siblingPath = sessionResume.claudeSessionPath(SIBLING_SESSION, join(dir, 'topic-brains', LANE));
    mkdirSync(join(siblingPath, '..'), { recursive: true });
    writeFileSync(siblingPath, '{}\n', 'utf8');
    assert.equal(await rateLimits.isWorkerCoolingDown('claude'), true, 'fixture sanity: the bench is active');
    assert.equal(await rateLimits.isWorkerCoolingDown('zclaude'), false, 'fixture sanity: the sibling is healthy');

    const resume = resumeFixture({
      lineage: [
        { worker: 'claude', session_id: SESSION_ID, started_at: new Date().toISOString() },
        { worker: 'zclaude', session_id: SIBLING_SESSION, started_at: new Date().toISOString() },
      ],
    });
    const { prompt, options, logs } = await prepare(resume);

    // The dispatch STAYS on the resumed-prompt path (the sibling's session is
    // attached) — the old log wording would have lied about forking.
    assert.ok(prompt.includes('You are continuing a conversation lane'), 'the resumed prompt stays with a healthy sibling');
    assert.ok(!prompt.includes('## Prior result'), 'the fork floor is not injected');
    const zclaudeWorker = { name: 'zclaude' } as never;
    const extra = options.getExtraArgs as ((w: never) => string[] | undefined) | undefined;
    assert.ok(typeof extra === 'function');
    const args = extra(zclaudeWorker);
    assert.ok(args !== undefined && args.includes('--resume'), 'the sibling hop carries resume args');
    assert.ok(args!.includes(SIBLING_SESSION), 'the sibling resumes its OWN session, not the benched worker\'s');
    const outcome = logs.find((l) => l.includes('resume attach skipped'));
    assert.ok(outcome !== undefined, 'the skip outcome line is logged');
    assert.ok(outcome.includes(`claude session ${SESSION_ID}`), 'the skipped session is named');
    assert.ok(outcome.includes('stays attached'), 'the line says a sibling stays attached — the truth');
    assert.ok(outcome.includes('zclaude'), 'the attached sibling is named');
  });
});

// The production wiring guard lives beside the other seam assertions:
// channel-engine-pa-surface.test.ts asserts loadEnginePa exposes
// workerCoolingDown (the PaSurface whitelist line), mirroring the
// dead-seam-trap precedent (AI-431 WP-D verify finding 1).
export type { PaSurface };
