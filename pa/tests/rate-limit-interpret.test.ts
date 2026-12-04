// rate-limit-interpreter tests (SPEC WP-B1, 2026-09-21).
// Every external seam is injected: ask (TypeSafe), recordRateLimit,
// alertAccountExhausted, isWorkerCoolingDown, isTypeSafeConfigured, now, PA_HOME.
// No network, no real state files.

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  interpretUnparseableEntries,
  INTERPRET_ACT_TTL_MS,
  INTERPRET_SKIP_TTL_MS,
  INTERPRET_CLASS_DEFAULT_MINUTES,
  INTERPRET_WINDOW_MINUTES,
} from '../src/lib/rate-limit-interpret.js';
import { rateLimitInterpreterJob, resolveMaxPerSweep } from '../src/lib/maintenance/jobs/rate-limit-interpreter.js';
import { findJob } from '../src/lib/maintenance/registry.js';
import type { TypeSafeRequest, TypeSafeResult, AskOptions, TypeSafeAnswer } from '../src/lib/typesafe-client.js';
import type { RateLimitClassification, RateLimitParseResult } from '../src/rate-limits.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

let dir: string;
let now: number;

const ledgerPath = () => join(dir, 'rate-limit-unparseable.jsonl');
const cursorPath = () => join(dir, 'rate-limit-interpreter-cursor.json');

function line(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    timestamp: new Date(now - 60_000).toISOString(),
    worker: 'zclaude',
    raw: 'HTTP 429 {"error":{"code":429,"message":"quota weirdness"}}',
    session_id: 'sess-1',
    reason: 'no-session-evidence',
    ...over,
  });
}

async function seed(lines: string[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(ledgerPath(), lines.join('\n') + '\n', 'utf8');
}

async function append(lines: string[]): Promise<void> {
  await appendFile(ledgerPath(), lines.join('\n') + '\n', 'utf8');
}

async function readCursor(): Promise<any> {
  return JSON.parse(await readFile(cursorPath(), 'utf8'));
}

interface CapturedAsk {
  ask: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;
  calls: { req: TypeSafeRequest; opts: AskOptions }[];
}

function askReturning(
  cls: string | null,
  win: string | null,
  confidence = 0.9,
): CapturedAsk {
  const calls: { req: TypeSafeRequest; opts: AskOptions }[] = [];
  const ask = (req: TypeSafeRequest, opts: AskOptions): Promise<TypeSafeResult> => {
    calls.push({ req, opts });
    const answers: Record<string, TypeSafeAnswer> = {};
    if (cls !== null) {
      answers.classification = { type: 'choice', choice: cls, probabilities: {}, confidence };
    }
    if (win !== null) {
      answers.reset_window = { type: 'choice', choice: win, probabilities: {}, confidence };
    }
    return Promise.resolve({
      ok: true,
      answers,
      usage: { inputTokens: 5, outputTokens: 3 },
      latencyMs: 1,
      status: 200,
      retries: 0,
    });
  };
  return { ask, calls };
}

function askFailing(error: 'timeout' | 'network' | 'http' = 'timeout'): CapturedAsk {
  const calls: { req: TypeSafeRequest; opts: AskOptions }[] = [];
  const ask = (req: TypeSafeRequest, opts: AskOptions): Promise<TypeSafeResult> => {
    calls.push({ req, opts });
    return Promise.resolve({ ok: false, error, latencyMs: 1, retries: 0 });
  };
  return { ask, calls };
}

interface Spies {
  recorded: { worker: string; minutes: number; reason: string; cls?: RateLimitClassification }[];
  alerts: { worker: string; result: RateLimitParseResult }[];
  cooling: string[];
}

function makeDeps(captured: CapturedAsk, opts: { cooling?: boolean; configured?: boolean } = {}) {
  const spies: Spies = { recorded: [], alerts: [], cooling: [] };
  const deps = {
    ask: captured.ask,
    recordRateLimitFn: async (worker: string, minutes?: number, reason?: string, cls?: RateLimitClassification) => {
      spies.recorded.push({ worker, minutes: minutes!, reason: reason!, cls });
    },
    alertFn: async (worker: string, result: RateLimitParseResult) => {
      spies.alerts.push({ worker, result });
    },
    isCoolingFn: async (worker: string) => {
      spies.cooling.push(worker);
      return opts.cooling ?? false;
    },
    configuredFn: () => opts.configured ?? true,
    nowFn: () => now,
    paHomeFn: () => dir,
  };
  return { spies, deps };
}

beforeEach(async () => {
  dir = await createTempPaHome();
  now = Date.now();
});

afterEach(async () => {
  await cleanup(dir);
});

describe('rate-limit-interpreter job declaration', () => {
  it('is declared for host pa, 24-hour cadence, non-destructive, sheddable, no targets', () => {
    const job = findJob('rate-limit-interpreter');
    assert.ok(job, 'rate-limit-interpreter must be registered');
    assert.equal(job.host, 'pa');
    const every = typeof job.everyMs === 'function' ? job.everyMs() : job.everyMs;
    assert.equal(every, DAY_MS);
    assert.equal(job.destructive, false);
    assert.equal(job.shedWhenDegraded, true);
    assert.deepEqual(job.targets, []);
  });

  it('run() is a no-op returning touched 0 on an empty PA_HOME', async () => {
    const res = await rateLimitInterpreterJob.run({ now, everyMs: DAY_MS });
    assert.equal(res.touched, 0);
    assert.equal(existsSync(cursorPath()), false, 'no cursor file when there is nothing to do');
  });

  it('resolveMaxPerSweep honors the env cap, default 5, rejects junk', () => {
    delete process.env.PA_RATE_LIMIT_INTERPRET_MAX_PER_SWEEP;
    assert.equal(resolveMaxPerSweep(), 5);
    process.env.PA_RATE_LIMIT_INTERPRET_MAX_PER_SWEEP = '7';
    assert.equal(resolveMaxPerSweep(), 7);
    for (const bad of ['0', '-2', 'abc', '', '2.5']) {
      process.env.PA_RATE_LIMIT_INTERPRET_MAX_PER_SWEEP = bad;
      assert.equal(resolveMaxPerSweep(), 5, `bad value ${JSON.stringify(bad)} falls back to 5`);
    }
    delete process.env.PA_RATE_LIMIT_INTERPRET_MAX_PER_SWEEP;
  });
});

describe('interpretUnparseableEntries', () => {
  it('typesafe unconfigured -> skips the whole pass, never touches the cursor', async () => {
    await seed([line(), line()]);
    const cap = askReturning('quota-daily', 'not_stated');
    const { spies, deps } = makeDeps(cap, { configured: false });
    const res = await interpretUnparseableEntries(deps);
    assert.equal(res.touched, 0);
    assert.deepEqual(res.detail, { skipped: 'typesafe-unconfigured' });
    assert.equal(cap.calls.length, 0, 'no asks');
    assert.equal(spies.recorded.length, 0);
    assert.equal(existsSync(cursorPath()), false, 'cursor must NOT be created — nothing was consumed');
  });

  it('acts on a confident non-unknown classification: cooldown recorded, cursor advanced, ask shape correct', async () => {
    await seed([line()]);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { spies, deps } = makeDeps(cap);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(res.touched, 1);
    assert.equal(cap.calls.length, 1);
    const { req, opts } = cap.calls[0];
    assert.equal(opts.purpose, 'rate-limit-interpret');
    assert.equal(opts.lenient, true, 'the ask uses the lenient per-question parse');
    assert.deepEqual(Object.keys(req.questions).sort(), ['classification', 'reset_window']);
    const clsQ = req.questions.classification;
    assert.equal(clsQ.type, 'choice');
    assert.deepEqual(
      Object.keys((clsQ as { criteria: Record<string, unknown> }).criteria).sort(),
      [
        'account-exhausted',
        'auth-error',
        'free-tier-exhausted',
        'quota-daily',
        'quota-exhausted',
        'quota-per-minute',
        'server-overload',
        'unknown',
        'usage-limit-session',
      ],
    );
    const winQ = req.questions.reset_window;
    assert.deepEqual(
      Object.keys((winQ as { criteria: Record<string, unknown> }).criteria).sort(),
      ['not_stated', 'over_24h', 'under_15m', 'under_1h', 'under_24h', 'under_6h'],
    );
    const state = req.state as { worker: string; raw: string; session_id?: string };
    assert.equal(state.worker, 'zclaude');
    assert.equal(state.session_id, 'sess-1');
    assert.ok(state.raw.includes('quota weirdness'));

    assert.equal(spies.recorded.length, 1);
    const rec = spies.recorded[0];
    assert.equal(rec.worker, 'zclaude');
    assert.equal(rec.minutes, INTERPRET_CLASS_DEFAULT_MINUTES['quota-daily']);
    assert.equal(rec.reason, 'interpreted unparseable output: quota-daily');
    assert.equal(rec.cls, 'quota-daily');
    assert.equal(spies.alerts.length, 0, 'non-terminal classes do not alert');

    const cursor = await readCursor();
    assert.equal(cursor.processedLines, 1, 'cursor advanced past the consumed line');
    assert.equal(Object.keys(cursor.recent).length, 1);
    const stamp = Object.values(cursor.recent)[0] as { at: number; kind: string };
    assert.equal(stamp.kind, 'acted');
    assert.equal(stamp.at, now);
    assert.ok(cursor.updatedAt);

    const detail = res.detail as Record<string, unknown>;
    assert.equal(detail.processed, 1);
    assert.deepEqual(detail.acted, [{ worker: 'zclaude', cls: 'quota-daily', minutes: 240 }]);
    assert.equal(detail.cap_hit, false);
  });

  it('state raw is capped at 1200 chars', async () => {
    await seed([line({ raw: 'x'.repeat(2000) })]);
    const cap = askReturning('unknown', null, 0.99);
    const { deps } = makeDeps(cap);
    await interpretUnparseableEntries(deps);
    const state = cap.calls[0].req.state as { raw: string };
    assert.equal(state.raw.length, 1200);
  });

  it('account-exhausted records the cooldown AND fires the alert with source llm-interpret', async () => {
    await seed([line({ worker: 'agy', raw: 'Individual quota reached' })]);
    const cap = askReturning('account-exhausted', 'not_stated', 0.95);
    const { spies, deps } = makeDeps(cap);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(res.touched, 1);
    assert.equal(spies.recorded.length, 1);
    assert.equal(spies.recorded[0].minutes, INTERPRET_CLASS_DEFAULT_MINUTES['account-exhausted']);
    assert.equal(spies.alerts.length, 1, 'the terminal class must page');
    const alert = spies.alerts[0];
    assert.equal(alert.worker, 'agy');
    assert.equal(alert.result.minutes, 360);
    assert.equal(alert.result.classification, 'account-exhausted');
    assert.equal(alert.result.source, 'llm-interpret');
    assert.equal(alert.result.raw, 'Individual quota reached');
  });

  it('minutes map: window floor raises the class default, never lowers it; not_stated and absent both fall back to the class default', async () => {
    const cases: { cls: string; win: string | null; want: number }[] = [
      { cls: 'quota-exhausted', win: 'under_6h', want: 360 },   // max(240, 360)
      { cls: 'server-overload', win: 'under_1h', want: 45 },   // max(45, 1) — window floor wins
      { cls: 'quota-daily', win: 'under_15m', want: 240 },     // max(10, 240) — class default wins
      { cls: 'auth-error', win: 'not_stated', want: 120 },     // class default
      { cls: 'usage-limit-session', win: null, want: 300 },    // absent answer -> class default
      { cls: 'quota-exhausted', win: 'over_24h', want: 1440 }, // max(1440, 360)
    ];
    for (const c of cases) {
      await append([line({ raw: `case ${c.cls}/${c.win}` })]);
      const cap = askReturning(c.cls, c.win, 0.9);
      const { spies, deps } = makeDeps(cap);
      await interpretUnparseableEntries(deps);
      assert.equal(spies.recorded.length, 1, `${c.cls}/${c.win} should record`);
      assert.equal(spies.recorded[0].minutes, c.want, `${c.cls}/${c.win} minutes`);
      now += 1; // keep dedup timestamps distinct per iteration
    }
  });

  it('below-floor confidence -> skipped, consumed, nothing written', async () => {
    await seed([line()]);
    const cap = askReturning('quota-daily', 'not_stated', 0.74);
    const { spies, deps } = makeDeps(cap);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(res.touched, 0);
    assert.equal(cap.calls.length, 1, 'the ask still happened');
    assert.equal(spies.recorded.length, 0);
    assert.equal(spies.alerts.length, 0);
    const cursor = await readCursor();
    assert.equal(cursor.processedLines, 1, 'below-floor entries are consumed');
    const stamp = Object.values(cursor.recent)[0] as { kind: string };
    assert.equal(stamp.kind, 'skipped');
    assert.equal((res.detail as Record<string, unknown>).below_floor, 1);
  });

  it('a confident unknown choice -> skipped, consumed, nothing written', async () => {
    await seed([line()]);
    const cap = askReturning('unknown', 'not_stated', 0.99);
    const { spies, deps } = makeDeps(cap);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(res.touched, 0);
    assert.equal(spies.recorded.length, 0);
    assert.equal((res.detail as Record<string, unknown>).below_floor, 1);
    assert.equal((await readCursor()).processedLines, 1);
  });

  it('cooling worker -> skipped_cooling, consumed, NO ask made', async () => {
    await seed([line()]);
    const cap = askReturning('quota-daily', 'not_stated');
    const { spies, deps } = makeDeps(cap, { cooling: true });
    const res = await interpretUnparseableEntries(deps);
    assert.equal(res.touched, 0);
    assert.equal(cap.calls.length, 0, 'a cooling worker never burns an ask');
    assert.deepEqual(spies.cooling, ['zclaude']);
    assert.equal((res.detail as Record<string, unknown>).skipped_cooling, 1);
    assert.equal((await readCursor()).processedLines, 1);
  });

  it('dedup: an acted entry is not re-asked inside 6h but IS re-asked after it', async () => {
    const raw = 'identical raw body for dedup';
    await seed([line({ raw })]);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { spies, deps } = makeDeps(cap);
    await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 1);

    now += 2 * HOUR;
    await append([line({ raw })]);
    const res2 = await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 1, 'same raw inside 6h must not re-ask');
    assert.equal((res2.detail as Record<string, unknown>).skipped_dedup, 1);
    assert.equal((await readCursor()).processedLines, 2, 'dedup-skipped lines are still consumed');
    assert.equal(spies.recorded.length, 1);

    now += INTERPRET_ACT_TTL_MS - 2 * HOUR + 1;
    await append([line({ raw })]);
    const res3 = await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 2, 'past the 6h acted TTL the entry is re-asked');
    assert.equal(spies.recorded.length, 2);
    assert.equal(res3.touched, 1);
  });

  it('dedup: a skipped entry is not re-asked inside 1h but IS re-asked after it', async () => {
    const raw = 'below-floor body';
    await seed([line({ raw })]);
    const cap = askReturning('quota-daily', 'not_stated', 0.5);
    const { deps } = makeDeps(cap);
    await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 1);

    now += 30 * 60_000;
    await append([line({ raw })]);
    const res2 = await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 1, 'same raw inside the 1h skipped TTL must not re-ask');
    assert.equal((res2.detail as Record<string, unknown>).skipped_dedup, 1);

    now += INTERPRET_SKIP_TTL_MS - 30 * 60_000 + 1;
    await append([line({ raw })]);
    await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 2, 'past the 1h skipped TTL the entry may be retried');
  });

  it('cap stops at N asks and leaves the rest for the next pass', async () => {
    const lines = Array.from({ length: 7 }, (_, i) => line({ raw: `entry-${i}` }));
    await seed(lines);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { spies, deps } = makeDeps(cap);

    const res1 = await interpretUnparseableEntries({ ...deps, maxPerSweep: 3 });
    assert.equal(cap.calls.length, 3, 'the sweep caps at 3 asks');
    assert.equal((await readCursor()).processedLines, 3, 'only the asked entries are consumed');
    assert.equal((res1.detail as Record<string, unknown>).cap_hit, true);

    const res2 = await interpretUnparseableEntries({ ...deps, maxPerSweep: 3 });
    assert.equal(cap.calls.length, 6);
    assert.equal((await readCursor()).processedLines, 6);
    assert.equal((res2.detail as Record<string, unknown>).cap_hit, true);

    const res3 = await interpretUnparseableEntries({ ...deps, maxPerSweep: 3 });
    assert.equal(cap.calls.length, 7);
    assert.equal((await readCursor()).processedLines, 7);
    assert.equal((res3.detail as Record<string, unknown>).cap_hit, false, 'last partial sweep does not flag cap_hit');
    assert.equal(spies.recorded.length, 7);
  });

  it('cap counts asks, not cheap skips: cooling/dedup/out-of-scope lines are consumed past a spent budget', async () => {
    const lines = [
      line({ raw: 'asked-1' }),
      line({ raw: 'x', reason: 'minutes-zero' }),   // out of scope — free
      line({ raw: 'cooling-worker', worker: 'codex' }), // cooling — free
      line({ raw: 'asked-2' }),
      line({ raw: 'left-for-next-pass' }),
    ];
    await seed(lines);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { spies, deps } = makeDeps(cap);
    // codex cools, zclaude does not.
    const depsCool = {
      ...deps,
      isCoolingFn: async (w: string) => {
        spies.cooling.push(w);
        return w === 'codex';
      },
    };
    const res = await interpretUnparseableEntries({ ...depsCool, maxPerSweep: 2 });
    assert.equal(cap.calls.length, 2, 'two asks used');
    assert.equal((await readCursor()).processedLines, 4, 'cheap skips still consumed; the 5th line waits');
    assert.equal((res.detail as Record<string, unknown>).cap_hit, true);
    assert.equal((res.detail as Record<string, unknown>).skipped_cooling, 1);
    assert.equal((res.detail as Record<string, unknown>).skipped_out_of_scope, 1);
  });

  it('out-of-scope reasons are consumed without an ask', async () => {
    await seed([
      line({ raw: 'a', reason: 'minutes-zero' }),
      line({ raw: 'b', reason: 'time-hint-unparsed' }),
      line({ raw: 'c', reason: 'unknown-pattern' }),
      line({ raw: 'd' }),
    ]);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { deps } = makeDeps(cap);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 1, 'only the in-scope entry is asked');
    assert.equal((await readCursor()).processedLines, 4, 'out-of-scope lines are still consumed');
    assert.equal((res.detail as Record<string, unknown>).skipped_out_of_scope, 3);
  });

  it('malformed lines are consumed and counted', async () => {
    await seed(['this is not json', '{"worker":123,"raw":"x","reason":"other"}', line()]);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { deps } = makeDeps(cap);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 1);
    assert.equal((await readCursor()).processedLines, 3);
    assert.equal((res.detail as Record<string, unknown>).malformed, 2);
  });

  it('a failed ask -> skipped stamp, consumed, nothing written', async () => {
    await seed([line()]);
    const cap = askFailing();
    const { spies, deps } = makeDeps(cap);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(res.touched, 0);
    assert.equal(spies.recorded.length, 0);
    assert.equal((res.detail as Record<string, unknown>).ask_failed, 1);
    const cursor = await readCursor();
    assert.equal(cursor.processedLines, 1);
    const stamp = Object.values(cursor.recent)[0] as { kind: string };
    assert.equal(stamp.kind, 'skipped', 'a failed ask stamps skipped (retried after 1h, never inside the pass)');
  });

  it('truncated ledger resets the cursor to 0 and replays', async () => {
    await seed([line({ raw: 'one' }), line({ raw: 'two' }), line({ raw: 'three' })]);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { deps } = makeDeps(cap);
    await interpretUnparseableEntries({ ...deps, maxPerSweep: 3 });
    assert.equal(cap.calls.length, 3);
    assert.equal((await readCursor()).processedLines, 3);

    // Rotation: the file is now shorter than the cursor.
    await seed([line({ raw: 'post-rotation' })]);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 4, 'the rotated-away cursor does not skip the surviving line');
    assert.equal((res.detail as Record<string, unknown>).rotated, true);
    assert.equal((await readCursor()).processedLines, 1, 'cursor counts the new file, not the old offset');
  });

  it('a corrupt cursor file is treated as no cursor', async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(cursorPath(), '{not json', 'utf8');
    await seed([line()]);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { deps } = makeDeps(cap);
    await interpretUnparseableEntries(deps);
    assert.equal(cap.calls.length, 1);
    assert.equal((await readCursor()).processedLines, 1);
  });

  it('a dedup stamp older than its TTL is pruned from the cursor on write', async () => {
    await mkdir(dir, { recursive: true });
    const stale = now - INTERPRET_ACT_TTL_MS - 1000;
    const fresh = now - 1000;
    await writeFile(
      cursorPath(),
      JSON.stringify({
        processedLines: 0,
        recent: {
          deadacted: { at: stale, kind: 'acted' },
          deadskipped: { at: now - INTERPRET_SKIP_TTL_MS - 1000, kind: 'skipped' },
          alive: { at: fresh, kind: 'acted' },
        },
        updatedAt: new Date(stale).toISOString(),
      }),
      'utf8',
    );
    await seed([line()]);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { deps } = makeDeps(cap);
    await interpretUnparseableEntries(deps);
    const cursor = await readCursor();
    assert.equal(cursor.recent.deadacted, undefined, 'expired acted stamp pruned');
    assert.equal(cursor.recent.deadskipped, undefined, 'expired skipped stamp pruned');
    assert.ok(cursor.recent.alive, 'live stamp kept');
  });

  it('empty ledger -> no cursor write, touched 0', async () => {
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const { deps } = makeDeps(cap);
    const res = await interpretUnparseableEntries(deps);
    assert.equal(res.touched, 0);
    assert.equal(cap.calls.length, 0);
    assert.equal(existsSync(cursorPath()), false);
  });
});
