// Operational switch kept on purpose (operator 2026-12-01): PA_AUTH_AUTO_RELOGIN. Only rollout safety switches are retired.
/**
 * Auto-trigger gate tests (agy phone-reauth wave, 2026-09-28 spec §7 T-C
 * list). `evaluateAutoRelogin` is pure — every row of the skip matrix is
 * exercised through the injected ctx; `maybeAutoRelogin` plumbing is tested
 * through the injected deps seams (no real spawns, no real ledger, temp
 * PA_HOME only).
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  AUTO_MAX_UNANSWERED_24H,
  AUTO_SPACING_MS,
  evaluateAutoRelogin,
  maybeAutoRelogin,
  QUIET_END_H,
  QUIET_START_H,
  type AutoReloginCtx,
  type AutoReloginDeps,
} from '../src/lib/auth/auto-relogin.js';
import { readRunState, type RunState } from '../src/lib/auth/relogin-run-state.js';
import type { AuthRequestRow } from '../src/lib/auth/store.js';

let dir: string;

const NOW = 1_800_000_000_000; // fixed reference epoch

function ctx(overrides: Partial<AutoReloginCtx> = {}): AutoReloginCtx {
  return {
    env: {},
    now: NOW,
    hour: 12,
    state: { active: {}, runs: [] },
    pending: [],
    credFresh: false,
    profileOk: true,
    provider: 'agy',
    autoEligible: true,
    ...overrides,
  };
}

function pendingRow(overrides: Partial<AuthRequestRow> = {}): AuthRequestRow {
  return {
    request_id: 'ir-x',
    task_id: 'vi-t',
    tenant_id: 't',
    shape: 'S3',
    provider: 'agy',
    kind: 'secret',
    status: 'pending',
    created_at: new Date(NOW - 60_000).toISOString(),
    expires_at: new Date(NOW + 900_000).toISOString(),
    state: null,
    code_verifier: null,
    redirect_uri: null,
    auth_id: null,
    answer_pointer: null,
    delivered_at: null,
    ...overrides,
  };
}

function runRecord(overrides: Record<string, unknown> = {}): any {
  return {
    provider: 'agy',
    pid: 999999,
    source: 'auto',
    started_at: new Date(NOW - 60_000).toISOString(),
    ended_at: new Date(NOW - 30_000).toISOString(),
    status: 'timeout',
    ...overrides,
  };
}

/** Deps that pass every gate — each test overrides the one knob it flips. */
function passDeps(overrides: Partial<AutoReloginDeps> = {}): AutoReloginDeps {
  return {
    env: {},
    now: () => NOW,
    hour: () => 12,
    readState: async () => ({ active: {}, runs: [] }),
    pendingRequests: () => [],
    credProbe: () => 'stale',
    isAlive: () => false,
    repoRootFn: async () => 'C:/example repo',
    ...overrides,
  };
}

/** Wide-record variants of the two injectors above — the same idiom
 *  `runRecord` already uses. They exist so the attended-tap rows below stay
 *  COMPILABLE against a source that does not carry the flag yet: an
 *  excess-property error would fail the whole build (`noEmitOnError`), leave
 *  dist stale and make the can-fail proof unreachable (it must produce test
 *  FAILs, not a build error). The post-patch field is present on both types;
 *  these casts simply keep the rows readable. */
function ctxWith(overrides: Record<string, unknown>): AutoReloginCtx {
  return { ...ctx(), ...overrides } as unknown as AutoReloginCtx;
}

function depsWith(overrides: Record<string, unknown>): AutoReloginDeps {
  return { ...passDeps(), ...overrides } as unknown as AutoReloginDeps;
}

describe('evaluateAutoRelogin — the pure §3 gate matrix', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('T-C1 a genuinely foreign worker is refused as not-agy', () => {
    const r = evaluateAutoRelogin('claude', ctx({ provider: 'claude', autoEligible: false }));
    assert.deepEqual(r, { spawned: false, reason: 'not-agy' });
    // 'agy' is the only gemini-family member.
  });

  it('T-C2 PA_AUTH_AUTO_RELOGIN=0 refuses as disabled', () => {
    const r = evaluateAutoRelogin('agy', ctx({ env: { PA_AUTH_AUTO_RELOGIN: '0' } }));
    assert.deepEqual(r, { spawned: false, reason: 'disabled' });
  });

  it('T-C3 a profile that is not stdin-answer refuses as no-profile', () => {
    const r = evaluateAutoRelogin('agy', ctx({ profileOk: false }));
    assert.deepEqual(r, { spawned: false, reason: 'no-profile' });
  });

  it('T-C4 the quiet window refuses (hour < 7); an afternoon hour proceeds', () => {
    assert.deepEqual(evaluateAutoRelogin('agy', ctx({ hour: 3 })), {
      spawned: false,
      reason: 'quiet-window',
    });
    assert.equal(evaluateAutoRelogin('agy', ctx({ hour: QUIET_START_H })).spawned, false);
    assert.equal(evaluateAutoRelogin('agy', ctx({ hour: QUIET_END_H })).spawned, true);
    assert.equal(evaluateAutoRelogin('agy', ctx({ hour: 12 })).spawned, true);
  });

  it('T-C5 fresh creds veto as fresh-creds (auto honors the C7 probe too)', () => {
    const r = evaluateAutoRelogin('agy', ctx({ credFresh: true }));
    assert.deepEqual(r, { spawned: false, reason: 'fresh-creds' });
  });

  it('T-C6 a live request row refuses as live-request; an EXPIRED row proceeds', () => {
    assert.deepEqual(evaluateAutoRelogin('agy', ctx({ pending: [pendingRow()] })), {
      spawned: false,
      reason: 'live-request',
    });
    // exchanging counts as live too
    assert.deepEqual(evaluateAutoRelogin('agy', ctx({ pending: [pendingRow({ status: 'exchanging' })] })), {
      spawned: false,
      reason: 'live-request',
    });
    // discriminating twin: an already-past expires_at row does NOT veto
    assert.equal(
      evaluateAutoRelogin('agy', ctx({ pending: [pendingRow({ expires_at: new Date(NOW - 1000).toISOString() })] }))
        .spawned,
      true,
      'an expired pending row must not veto — expires_at is consulted'
    );
    // a different provider's live row does not veto agy
    assert.equal(
      evaluateAutoRelogin('agy', ctx({ pending: [pendingRow({ provider: 'claude' })] })).spawned,
      true
    );
  });

  it('T-C6b the TAPPED card is exempt from live-request; a sibling live row still vetoes', () => {
    // 2026-09-29 evergreen-card fix: the operator tapping "Get a new link" on a
    // card whose run is dead must be able to start a run even while that card
    // is still inside its widget window (900 s on agy). Without the exemption
    // the restart arm 503s for the whole window - exactly the incident.
    const tapped = pendingRow();
    assert.equal(
      evaluateAutoRelogin('agy', ctx({ pending: [tapped], exceptRequestId: tapped.request_id })).spawned,
      true,
      'the card being asked about must not veto its own restart'
    );
    // discriminating twin: a DIFFERENT live row for the same provider still vetoes
    assert.deepEqual(
      evaluateAutoRelogin('agy', ctx({ pending: [tapped, pendingRow({ request_id: 'ir-sibling' })], exceptRequestId: tapped.request_id })),
      { spawned: false, reason: 'live-request' },
      'exempting one row must not exempt the provider'
    );
    // and the exemption is not a free pass past the state gate
    assert.deepEqual(
      evaluateAutoRelogin('agy', {
        ...ctx({ pending: [tapped], exceptRequestId: tapped.request_id }),
        state: { active: { agy: runRecord({ pid: 424242 }) }, runs: [] },
      }),
      { spawned: false, reason: 'run-active' },
      'a genuinely live run still refuses - acquireRun remains the boundary'
    );
  });

  it('T-C7 a live active run refuses as run-active; a dead one proceeds (via plumbing)', async () => {
    const liveState: RunState = {
      active: { agy: runRecord({ pid: 777777, ended_at: undefined }) },
      runs: [],
    };
    const r1 = await maybeAutoRelogin(
      'agy',
      passDeps({
        readState: async () => liveState,
        isAlive: () => true,
      })
    );
    assert.deepEqual(r1, { spawned: false, reason: 'run-active' });

    const spawned: unknown[] = [];
    const r2 = await maybeAutoRelogin(
      'agy',
      passDeps({
        readState: async () => liveState,
        isAlive: () => false, // the recorded pid is dead — stale record
        spawnFn: () => {
          spawned.push(1);
          return { pid: 31337, unref() {} };
        },
      })
    );
    assert.equal(r2.spawned, true, 'a dead-pid record must not block');
    assert.equal(spawned.length, 1);
  });

  it('T-C8 last_auto_spawn_at inside the spacing window refuses auto-backoff', async () => {
    const nearState: RunState = {
      active: {},
      runs: [],
      last_auto_spawn_at: new Date(NOW - 10 * 60_000).toISOString(), // 10 min ago < 30
    };
    const r = await maybeAutoRelogin('agy', passDeps({ readState: async () => nearState }));
    assert.deepEqual(r, { spawned: false, reason: 'auto-backoff' });

    const farState: RunState = {
      active: {},
      runs: [],
      last_auto_spawn_at: new Date(NOW - 40 * 60_000).toISOString(), // 40 min ago > 30
    };
    const r2 = await maybeAutoRelogin(
      'agy',
      passDeps({ readState: async () => farState, spawnFn: () => ({ pid: 1, unref() {} }) })
    );
    assert.equal(r2.spawned, true, `spacing satisfied at 40 min (AUTO_SPACING_MS=${AUTO_SPACING_MS})`);
  });

  it('T-C9 two unanswered auto runs in 24 h refuse auto-backoff; a completed run does not count', async () => {
    const unanswered: RunState = {
      active: {},
      runs: [
        runRecord({ started_at: new Date(NOW - 2 * 3600_000).toISOString(), status: 'timeout' }),
        runRecord({ started_at: new Date(NOW - 5 * 3600_000).toISOString(), status: 'failed' }),
      ],
    };
    const r = await maybeAutoRelogin('agy', passDeps({ readState: async () => unanswered }));
    assert.deepEqual(r, { spawned: false, reason: 'auto-backoff' });

    const oneCompleted: RunState = {
      active: {},
      runs: [
        runRecord({ started_at: new Date(NOW - 2 * 3600_000).toISOString(), status: 'timeout' }),
        runRecord({ started_at: new Date(NOW - 5 * 3600_000).toISOString(), status: 'completed' }),
      ],
    };
    const r2 = await maybeAutoRelogin(
      'agy',
      passDeps({ readState: async () => oneCompleted, spawnFn: () => ({ pid: 1, unref() {} }) })
    );
    assert.equal(
      r2.spawned,
      true,
      `only ${AUTO_MAX_UNANSWERED_24H} UNANSWERED auto runs trip the cap — completed is exempt`
    );

    // and a manual run never counts toward the AUTO cap
    const manualRuns: RunState = {
      active: {},
      runs: [
        runRecord({ source: 'manual' }),
        runRecord({ source: 'manual' }),
        runRecord({ source: 'manual' }),
      ],
    };
    const r3 = await maybeAutoRelogin(
      'agy',
      passDeps({ readState: async () => manualRuns, spawnFn: () => ({ pid: 1, unref() {} }) })
    );
    assert.equal(r3.spawned, true);
  });

  // ---------------------------------------------------------------------------
  // Attended taps — 2026-10-05 wave (spec §Fix 1). An operator tapping "Get a new
  // link" IS the operator asking, so `attended` skips exactly the three gates
  // that exist to protect a SLEEPING operator (quiet window, 30-min spacing, the
  // 2-unanswered/24h cap) and binds every other one. The worker-exec
  // failure-trigger path passes no flag, so it stays unattended.
  // ---------------------------------------------------------------------------

  /** A state that trips all three unattended-sleep gates at once. */
  function crowdedState(overrides: Partial<RunState> = {}): RunState {
    return {
      active: {},
      runs: [
        runRecord({ started_at: new Date(NOW - 2 * 3600_000).toISOString(), status: 'timeout' }),
        runRecord({ started_at: new Date(NOW - 5 * 3600_000).toISOString(), status: 'failed' }),
      ],
      last_auto_spawn_at: new Date(NOW - 10 * 60_000).toISOString(), // < AUTO_SPACING_MS
      ...overrides,
    };
  }

  it('AT-1 an attended tap spawns inside the quiet window, inside spacing, past the unanswered cap', async () => {
    const state = crowdedState();
    const spawns: unknown[] = [];
    const r = await maybeAutoRelogin(
      'agy',
      depsWith({
        attended: true,
        hour: () => 3, // inside QUIET_START_H(0) .. QUIET_END_H(7)
        readState: async () => state,
        spawnFn: () => {
          spawns.push(1);
          return { pid: 31337, unref() {} };
        },
      })
    );
    // Through the PLUMBING, so this row also proves the flag reaches BOTH
    // evaluate passes: pass 1 is what the quiet window would have refused,
    // pass 2 is where spacing + the cap live.
    assert.equal(r.spawned, true, `attended tap refused: ${JSON.stringify(r)}`);
    assert.equal(spawns.length, 1);
    // …and the pure gate reaches the same verdict for the same injected state.
    assert.equal(evaluateAutoRelogin('agy', ctxWith({ attended: true, hour: 3, state })).spawned, true);
  });

  it('AT-2 the SAME state without attended still refuses — the unattended regression guard', async () => {
    const crowded = crowdedState();
    const spawns: unknown[] = [];
    const record = {
      spawnFn: () => {
        spawns.push(1);
        return { pid: 1, unref() {} };
      },
    };
    // hour 3: the quiet window is the FIRST gate in §3 order, so it is the
    // reason reported — the two state gates sit behind it.
    assert.deepEqual(
      await maybeAutoRelogin('agy', depsWith({ ...record, hour: () => 3, readState: async () => crowded })),
      { spawned: false, reason: 'quiet-window' }
    );
    assert.deepEqual(evaluateAutoRelogin('agy', ctx({ hour: 3, state: crowded })), {
      spawned: false,
      reason: 'quiet-window',
    });
    // hour 12 — quiet window behind us, so the refusal names the state gates the
    // attended tap skipped. Spacing is checked first.
    assert.deepEqual(
      await maybeAutoRelogin('agy', depsWith({ ...record, hour: () => 12, readState: async () => crowded })),
      { spawned: false, reason: 'auto-backoff' }
    );
    // discriminating twins: drop spacing and the cap alone still refuses…
    const capOnly: RunState = { ...crowded, last_auto_spawn_at: new Date(NOW - 40 * 60_000).toISOString() };
    assert.deepEqual(
      await maybeAutoRelogin('agy', depsWith({ ...record, hour: () => 12, readState: async () => capOnly })),
      { spawned: false, reason: 'auto-backoff' },
      'the unanswered cap alone still refuses unattended'
    );
    // …and so does dropping the cap and keeping spacing.
    const spacingOnly: RunState = { ...crowded, runs: [] };
    assert.deepEqual(
      await maybeAutoRelogin('agy', depsWith({ ...record, hour: () => 12, readState: async () => spacingOnly })),
      { spawned: false, reason: 'auto-backoff' },
      'the spacing gate alone still refuses unattended'
    );
    assert.equal(spawns.length, 0, 'no unattended refusal may ever reach the spawner');
  });

  it('AT-3 attended does NOT excuse a live run — run-active still refuses', async () => {
    const live: RunState = {
      ...crowdedState(),
      active: { agy: runRecord({ pid: 777777, ended_at: undefined }) },
    };
    // The crowded state is present on purpose: run-active is the ONLY gate left
    // to refuse, so this row cannot pass by accident.
    assert.deepEqual(evaluateAutoRelogin('agy', ctxWith({ attended: true, hour: 3, state: live })), {
      spawned: false,
      reason: 'run-active',
    });
    const r = await maybeAutoRelogin(
      'agy',
      depsWith({
        attended: true,
        hour: () => 3,
        readState: async () => live,
        isAlive: () => true,
        spawnFn: () => ({ pid: 1, unref() {} }),
      })
    );
    assert.deepEqual(r, { spawned: false, reason: 'run-active' });
  });

  it('AT-4 attended never overrides the PA_AUTH_AUTO_RELOGIN=0 kill switch', () => {
    assert.deepEqual(evaluateAutoRelogin('agy', ctxWith({ attended: true, env: { PA_AUTH_AUTO_RELOGIN: '0' } })), {
      spawned: false,
      reason: 'disabled',
    });
    // and the two profile gates above it are untouched too
    assert.deepEqual(
      evaluateAutoRelogin('agy', ctxWith({ attended: true, provider: 'claude', autoEligible: false })),
      { spawned: false, reason: 'not-agy' }
    );
    assert.deepEqual(evaluateAutoRelogin('agy', ctxWith({ attended: true, profileOk: false })), {
      spawned: false,
      reason: 'no-profile',
    });
  });

  it('AT-5 attended never overrides the fresh-creds veto or a sibling live request', () => {
    assert.deepEqual(evaluateAutoRelogin('agy', ctxWith({ attended: true, credFresh: true })), {
      spawned: false,
      reason: 'fresh-creds',
    });
    // the tapped row is still exempt, but a SIBLING live row for the same
    // provider still vetoes an attended tap
    const tapped = pendingRow();
    assert.deepEqual(
      evaluateAutoRelogin(
        'agy',
        ctxWith({
          attended: true,
          pending: [tapped, pendingRow({ request_id: 'ir-sibling' })],
          exceptRequestId: tapped.request_id,
        })
      ),
      { spawned: false, reason: 'live-request' }
    );
  });
});

describe('maybeAutoRelogin — the async plumbing', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('T-C10 the spawn is a detached pa auth relogin --provider agy --source auto and spacing is stamped', async () => {
    const captured: { argv0?: string; argv?: string[]; opts?: any; unrefCalled: boolean } = {
      unrefCalled: false,
    };
    const res = await maybeAutoRelogin(
      'agy',
      passDeps({
        spawnFn: (argv0: string, argv: string[], opts: object) => {
          captured.argv0 = argv0;
          captured.argv = argv;
          captured.opts = opts;
          return {
            pid: 424242,
            unref() {
              captured.unrefCalled = true;
            },
          };
        },
      })
    );
    assert.equal(res.spawned, true);
    if (res.spawned) assert.equal(res.pid, 424242);
    assert.equal(captured.argv0, process.execPath);
    const argv = captured.argv ?? [];
    assert.ok(argv.includes('auth'), `argv missing 'auth': ${JSON.stringify(argv)}`);
    assert.ok(argv.includes('relogin'), `argv missing 'relogin': ${JSON.stringify(argv)}`);
    assert.ok(argv.includes('--provider'), `argv missing '--provider': ${JSON.stringify(argv)}`);
    assert.ok(argv.includes('agy'), `argv missing 'agy': ${JSON.stringify(argv)}`);
    assert.ok(argv.includes('--source'), `argv missing '--source': ${JSON.stringify(argv)}`);
    assert.ok(argv.includes('auto'), `argv missing 'auto': ${JSON.stringify(argv)}`);
    assert.ok(argv.some((a) => a.endsWith(join('pa', 'dist', 'bin', 'pa.js'))), `argv[0] must be the pa.js entrypoint: ${JSON.stringify(argv)}`);
    assert.equal(captured.opts?.detached, true);
    assert.equal(captured.opts?.stdio, 'ignore');
    assert.equal(captured.opts?.windowsHide, true);
    assert.equal(captured.unrefCalled, true);
    // spacing stamped on the REAL state file (temp PA_HOME) — the spec pins
    // the stamp happening before spawn, so it lands even when deps read a
    // fake state.
    const state = await readRunState();
    assert.ok(typeof state.last_auto_spawn_at === 'string', 'noteAutoSpawn stamped the spacing mark');
    assert.deepEqual(state.active, {}, 'the spawner never writes active — the child acquires it');
  });

  it('T-C11 a throwing spawnFn reports spawn-error and never propagates', async () => {
    const res = await maybeAutoRelogin(
      'agy',
      passDeps({
        spawnFn: () => {
          throw new Error('spawn exploded');
        },
      })
    );
    assert.deepEqual(res, { spawned: false, reason: 'spawn-error' });
  });

  it('T-C12 fresh-creds outranks dedup rows — and readState is never called (cheap-first)', async () => {
    let readStateCalls = 0;
    const res = await maybeAutoRelogin(
      'agy',
      passDeps({
        credProbe: () => 'fresh',
        pendingRequests: () => [pendingRow()], // live row present too
        readState: async () => {
          readStateCalls++;
          return { active: {}, runs: [] };
        },
      })
    );
    assert.deepEqual(res, { spawned: false, reason: 'fresh-creds' });
    assert.equal(readStateCalls, 0, 'the fresh-creds veto must not pay a state-file read');
  });
});
