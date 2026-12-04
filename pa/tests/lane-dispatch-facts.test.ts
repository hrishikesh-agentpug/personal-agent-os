// WP-B (routing-brain-owns-dispatch SPEC §2 WP-B, 2026-10-19) — unit tests for
// the lane dispatch facts provider. Every I/O seam is injected (listThreadsFn,
// fenceFn, ledgerFn, sessionValidFn): NO store dir, NO ledger, NO session home,
// NO live state. The table-parity cases run the REAL pure decider
// (decideLaneContinuation) over the same facts the provider saw.
import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  readLaneDispatchFacts,
  type ReadLaneDispatchFactsDeps,
} from '../src/lib/lane-engine/dispatch-facts.js';
import {
  decideLaneContinuation,
  type LaneConversationFacts,
  type LaneContinuationFacts,
} from '../src/lib/lane-engine/conversation-continuation.js';
import type { ThreadRecord, ThreadSessionInfo } from '../src/lib/lane-engine/thread-store.js';

const vi = (i: number): string => `vi-${String(i).padStart(12, '0')}`;
const VI_A = vi(1); // the incumbent's prior task
const VI_B = vi(2); // this turn's task
const KEY = '0_5';
const WORKDIR = '/tmp/wp-b-wd';
const SESSION: ThreadSessionInfo = {
  session_id: 'sess-wp-b',
  worker: 'claude',
  started_at: new Date().toISOString(),
};

function rec(over: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: 't-2',
    n: 2,
    title: 'turn',
    goal: 'the original ask',
    status: 'done',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workdir: WORKDIR,
    runSeq: 1,
    attempts: 3,
    pendingInput: [],
    voiceTaskIds: [VI_A],
    session: { ...SESSION },
    ...over,
  };
}

const LEDGER_OPEN: LaneConversationFacts = {
  conversationId: 'conv-1',
  taskIds: [VI_A, VI_B],
  openTaskIds: new Set([VI_B]),
};
const LEDGER_ALL_TERMINAL: LaneConversationFacts = {
  conversationId: 'conv-1',
  taskIds: [VI_A, VI_B],
  openTaskIds: new Set<string>(),
};

interface Case {
  incumbent?: ThreadRecord;
  threads?: ThreadRecord[];
  ledger?: LaneConversationFacts;
  sessionValid?: boolean;
  fence?: boolean | 'unknown';
  throwFence?: boolean;
  throwLedger?: boolean;
  throwList?: boolean;
  chainHead?: string;
  workdir?: string;
}

function deps(c: Case): ReadLaneDispatchFactsDeps {
  return {
    listThreadsFn: c.throwList
      ? async () => {
          throw new Error('store down');
        }
      : async () => c.threads ?? (c.incumbent === undefined ? [] : [c.incumbent]),
    fenceFn: c.throwFence
      ? () => {
          throw new Error('fence blind');
        }
      : () => c.fence ?? false,
    ledgerFn: c.throwLedger
      ? () => {
          throw new Error('ledger down');
        }
      : () => c.ledger,
    sessionValidFn: async () => c.sessionValid ?? true,
  };
}

function run(c: Case, voiceTaskIds: readonly string[] = [VI_B]): ReturnType<typeof readLaneDispatchFacts> {
  return readLaneDispatchFacts(
    { key: KEY, voiceTaskIds, workdir: c.workdir ?? WORKDIR, chainHead: c.chainHead },
    deps(c),
  );
}

describe('readLaneDispatchFacts', () => {
  it('capture_exists: true with a valid captured session, false with an invalid one or no incumbent', async () => {
    const ok = await run({ incumbent: rec(), ledger: LEDGER_OPEN });
    assert.equal(ok.facts.capture_exists, true);
    assert.equal(ok.facts.session_worker, 'claude');

    const invalid = await run({ incumbent: rec(), ledger: LEDGER_OPEN, sessionValid: false });
    assert.equal(invalid.facts.capture_exists, false);
    assert.equal(invalid.facts.session_worker, 'claude'); // captured but unhealthy

    const none = await run({ ledger: LEDGER_OPEN });
    assert.equal(none.facts.capture_exists, false);
    assert.equal(none.facts.session_worker, undefined);
  });

  it('cli_compatible: the session CLI itself and its RESUME_COMPATIBLE sibling are true, a foreign head is false, an absent head leaves the field ABSENT', async () => {
    const same = await run({ incumbent: rec(), ledger: LEDGER_OPEN, chainHead: 'claude' });
    assert.equal(same.facts.cli_compatible, true);
    const sibling = await run({ incumbent: rec(), ledger: LEDGER_OPEN, chainHead: 'zclaude' });
    assert.equal(sibling.facts.cli_compatible, true);
    const foreign = await run({ incumbent: rec(), ledger: LEDGER_OPEN, chainHead: 'agy' });
    assert.equal(foreign.facts.cli_compatible, false);
    const absent = await run({ incumbent: rec(), ledger: LEDGER_OPEN });
    assert.equal('cli_compatible' in absent.facts, false);
  });

  it('in_flight: a visible fence is the boolean verbatim; a fence seam that throws or answers unknown is \'unknown\' — NEVER false', async () => {
    const visible = await run({ incumbent: rec(), ledger: LEDGER_OPEN, fence: true });
    assert.equal(visible.facts.in_flight, true);
    const visibleFalse = await run({ incumbent: rec(), ledger: LEDGER_OPEN, fence: false });
    assert.equal(visibleFalse.facts.in_flight, false);

    const threw = await run({ incumbent: rec(), ledger: LEDGER_OPEN, throwFence: true });
    assert.equal(threw.facts.in_flight, 'unknown');
    const blind = await run({ incumbent: rec(), ledger: LEDGER_OPEN, fence: 'unknown' });
    assert.equal(blind.facts.in_flight, 'unknown');
  });

  it('completion_mismatch: true only when the ledger shows every turn id terminal; false with an open id or an unreadable ledger', async () => {
    const done = await run({ incumbent: rec(), ledger: LEDGER_ALL_TERMINAL, chainHead: 'claude' });
    assert.equal(done.facts.completion_mismatch, true);
    const open = await run({ incumbent: rec(), ledger: LEDGER_OPEN });
    assert.equal(open.facts.completion_mismatch, false);
    const unreadable = await run({ incumbent: rec(), ledger: undefined });
    assert.equal(unreadable.facts.completion_mismatch, false);
    const threw = await run({ incumbent: rec(), throwLedger: true });
    assert.equal(threw.facts.completion_mismatch, false);
  });

  it('retry_count: the incumbent record attempts verbatim; 0 with no incumbent', async () => {
    const withRec = await run({ incumbent: rec({ attempts: 4 }), ledger: LEDGER_OPEN });
    assert.equal(withRec.facts.retry_count, 4);
    const none = await run({ ledger: LEDGER_OPEN });
    assert.equal(none.facts.retry_count, 0);
  });

  it('tableVerdict parity, wake: matches decideLaneContinuation (resume) on the same facts', async () => {
    const c: Case = { incumbent: rec(), ledger: LEDGER_OPEN, chainHead: 'claude', fence: false };
    const out = await run(c);
    const expected = decideLaneContinuation(tableFacts(c));
    assert.equal(expected.kind, 'wake');
    assert.equal(out.tableVerdict, 'resume');
  });

  it('tableVerdict parity, spawn: matches decideLaneContinuation (workdir-mismatch) on the same facts', async () => {
    const c: Case = { incumbent: rec(), ledger: LEDGER_OPEN, chainHead: 'claude', workdir: '/tmp/elsewhere' };
    const out = await run(c);
    const expected = decideLaneContinuation(tableFacts(c));
    assert.equal(expected.kind, 'spawn');
    assert.equal(out.tableVerdict, 'fresh');
  });

  it('inflightView: in-flight records newest-first, capped at 3; undefined when the store itself is unreadable', async () => {
    const inFlightThree = [
      rec({ id: 't-1', n: 1, voiceTaskIds: [VI_A] }),
      rec({ id: 't-2', n: 2 }),
      rec({ id: 't-3', n: 3 }),
      rec({ id: 't-4', n: 4 }),
      rec({ id: 't-5', n: 5 }),
    ];
    const seen: string[] = [];
    const out = await readLaneDispatchFacts(
      { key: KEY, voiceTaskIds: [VI_B], workdir: WORKDIR, chainHead: undefined },
      {
        listThreadsFn: async () => inFlightThree,
        ledgerFn: () => LEDGER_OPEN,
        fenceFn: (_key, id) => {
          seen.push(id);
          return id !== 't-4'; // four in flight; the cap holds 3
        },
        sessionValidFn: async () => true,
      },
    );
    assert.deepEqual(out.inflightView?.map((r) => r.id), ['t-5', 't-3', 't-2']);
    assert.deepEqual(out.inflightView?.map((r) => r.status), ['done', 'done', 'done']);
    // the fence was consulted per record, including the incumbent lookup
    assert.ok(seen.includes('t-2'));
    const broken = await readLaneDispatchFacts(
      { key: KEY, voiceTaskIds: [VI_B], workdir: WORKDIR },
      deps({ throwList: true }),
    );
    assert.equal(broken.inflightView, undefined);
  });

  it('never throws: a wholly failed composition degrades to the honest floor', async () => {
    const out = await run({ throwList: true, throwLedger: true, throwFence: true });
    assert.deepEqual(out.facts, {
      capture_exists: false,
      in_flight: 'unknown',
      completion_mismatch: false,
      retry_count: 0,
    });
    assert.equal(out.tableVerdict, 'fresh');
  });
});

/** The LaneContinuationFacts mirror of a Case — the test's own hand-built
 *  parity baseline, resolved exactly as continueLaneConversation resolves
 *  them (sessionUsable/inFlight the booleans the provider saw). */
function tableFacts(c: Case): LaneContinuationFacts {
  const incumbent = c.incumbent;
  return {
    threads: c.threads ?? (incumbent ? [incumbent] : []),
    voiceTaskIds: [VI_B],
    chainHead: c.chainHead,
    workdir: c.workdir ?? WORKDIR,
    conversationId: c.ledger?.conversationId,
    siblingTaskIds: (c.ledger?.taskIds ?? []).filter((id) => ![VI_B].includes(id)),
    openTaskIds: c.ledger?.openTaskIds ?? new Set<string>(),
    sessionUsable: c.sessionValid ?? true,
    inFlight: c.fence === true,
    pendingInputCap: 5,
  };
}
