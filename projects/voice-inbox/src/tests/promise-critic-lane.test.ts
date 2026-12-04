/**
 * Promise-critic vi-side seam (2026-10-16): runPwaMetaActions — the ONE vi
 * answer-finalization seam both engine paths harvest through — runs pa's ONE
 * promise critic (moved into pa/src/lib/promise-critic.ts this wave; the bot
 * lane logs the same record shape from its reply-send seam). A promise-shaped
 * lane reply that armed no follow-up this turn (registered watch_job, delivered
 * question, fired run_skill) records one unarmed_promise row in
 * rules-violations.jsonl; an armed or phrase-free reply records nothing.
 *
 * Drives the REAL seam over the REAL pa critic (not a stub), temp PA_HOME.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, existsSync, readFileSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runPwaMetaActions, type LaneDispatch, type LaneExecutorDeps } from '../lane-executor.js';
import { runPromiseCritic } from '../../../../pa/dist/src/lib/promise-critic.js';
import { parsePaMeta, PA_META_PROTECTED_SKILLS } from '../../../../pa/dist/src/lib/pa-meta.js';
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

/** Minimal fake child: `close` fires async with `code`; `on` chains
 *  (run_skill does `.on('error', …).unref()`); `unref` no-ops. */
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

function makeJob(): LaneDispatch {
  return {
    key: '0_7',
    th: 3,
    resource: 'pwa-0_7-th3',
    task_ids: ['vi-abc123def456'],
    text: 'check the thing',
    q_id: 'q1',
    started_at: new Date().toISOString(),
  };
}

function makeDeps(opts?: { addWatchOk?: boolean }): LaneExecutorDeps {
  return {
    pa: {
      parsePaMeta,
      PA_META_PROTECTED_SKILLS,
      validateWatchInput: () => ({ ok: true }),
      addWatchJob: async () =>
        opts?.addWatchOk === false ? { ok: false as const, error: 'bad check' } : { ok: true as const, watch: { id: 'w-test' } },
      appendKbNote: async () => true,
      runPromiseCritic,
    },
    paHomeDir: TURN_LOG_HOME,
    repoRoot: TURN_LOG_HOME,
    spawnFn: (() => fakeSpawnExit(0)) as unknown as LaneExecutorDeps['spawnFn'],
    logFn: () => {},
  } as unknown as LaneExecutorDeps;
}

const PROMISE_REPLY = "Done — I'll check the rest the next time you message.";

describe('promise-critic vi seam (runPwaMetaActions)', () => {
  beforeEach(() => {
    TEST_HOME = mkdtempSync(join(tmpdir(), 'vi-promise-critic-'));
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

  it('a promise-shaped reply with no armed action records one unarmed_promise row', async () => {
    const notices = await runPwaMetaActions(makeJob(), PROMISE_REPLY, makeDeps(), () => {});
    assert.deepEqual(notices, []);
    const rows = readViolations();
    assert.equal(rows.length, 1, 'exactly one violation row');
    assert.equal(rows[0].check_kind, 'unarmed_promise');
    assert.equal(rows[0].rule_id, 'promise-detector');
    assert.equal(rows[0].chat_id, 0);
    assert.equal(rows[0].thread_id, 7);
    assert.equal(rows[0].reply_ref_id, null, 'a PWA lane mints no ref-id');
    assert.ok(String(rows[0].excerpt).includes("I'll check"), 'excerpt keeps the promise context');
  });

  it('a registered watch_job this turn arms the follow-up — no row', async () => {
    const output = `${PROMISE_REPLY}\n[PA_META]: {"actions":[{"type":"watch_job","description":"watch the log","check":{"type":"file_exists","path":"x.log"}}]}`;
    await runPwaMetaActions(makeJob(), output, makeDeps(), () => {});
    assert.equal(readViolations().length, 0, 'registered watch → armed → no violation');
  });

  it('a delivered question this turn arms the follow-up — no row', async () => {
    const output = `${PROMISE_REPLY}\n[PA_META]: {"actions":[{"type":"question","task_id":"vi-abc123def456","text":"which file?","options":["a","b"]}]}`;
    await runPwaMetaActions(makeJob(), output, makeDeps(), () => {});
    assert.equal(readViolations().length, 0, 'delivered question → armed → no violation');
  });

  it('a fired run_skill this turn arms the follow-up — no row', async () => {
    const output = `${PROMISE_REPLY}\n[PA_META]: {"actions":[{"type":"run_skill","skill":"reminders"}]}`;
    await runPwaMetaActions(makeJob(), output, makeDeps(), () => {});
    assert.equal(readViolations().length, 0, 'fired run_skill → armed → no violation');
  });

  it('a REJECTED watch_job does not arm — the violation still logs', async () => {
    const output = `${PROMISE_REPLY}\n[PA_META]: {"actions":[{"type":"watch_job","description":"watch the log","check":{"type":"file_exists","path":"x.log"}}]}`;
    await runPwaMetaActions(makeJob(), output, makeDeps({ addWatchOk: false }), () => {});
    const rows = readViolations();
    assert.equal(rows.length, 1, 'a rejected watch is not an armed mechanism');
    assert.equal(rows[0].check_kind, 'unarmed_promise');
  });

  it('the checked text is the CLEANED reply — a promise phrase only inside the PA_META envelope never fires', async () => {
    const output = `Answer delivered.\n[PA_META]: {"actions":[{"type":"kb_note","domain":"d","note":"I'll check the next time you message"}]}`;
    await runPwaMetaActions(makeJob(), output, makeDeps(), () => {});
    assert.equal(readViolations().length, 0, 'envelope contents are not reply text');
  });
});
