// rate-limit-interpreter job — digest seam tests (SPEC WP-B1, 2026-09-21).
// All external seams are injected: runDigest (never spawns Python),
// deliver (never sends real output), and interpreter deps (ask, configuredFn,
// isCoolingFn, recordRateLimitFn, paHomeFn).

import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { runRateLimitInterpreterJob, type RateLimitInterpreterDeps } from '../src/lib/maintenance/jobs/rate-limit-interpreter.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';
import type { TypeSafeRequest, TypeSafeResult, AskOptions, TypeSafeAnswer } from '../src/lib/typesafe-client.js';

let dir: string;
let now: number;

const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  dir = await createTempPaHome();
  now = Date.now();
});

afterEach(async () => {
  await cleanup(dir);
});

function makeCtx(): MaintenanceJobContext {
  return { now, everyMs: DAY_MS };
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

function ledgerLine(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    timestamp: new Date(now - 60_000).toISOString(),
    worker: 'zclaude',
    raw: 'HTTP 429 {"error":{"code":429}}',
    session_id: 'sess-1',
    reason: 'no-session-evidence',
    ...over,
  });
}

async function seedLedger(dir: string, lines: string[]): Promise<void> {
  const ledgerPath = join(dir, 'rate-limit-unparseable.jsonl');
  await mkdir(dir, { recursive: true });
  await writeFile(ledgerPath, lines.join('\n') + '\n', 'utf8');
}

describe('runRateLimitInterpreterJob — digest seam', () => {
  it('(a) digest prints NO_OUTPUT -> deliver not called, detail.digest === "none"', async () => {
    const deliverCalls: { subject: string; body: string }[] = [];
    const deps: RateLimitInterpreterDeps = {
      runDigest: () => Promise.resolve('NO_OUTPUT'),
      deliver: async (input) => { deliverCalls.push(input); },
      paHomeFn: () => dir,
    };
    const res = await runRateLimitInterpreterJob(makeCtx(), deps);
    assert.equal(deliverCalls.length, 0, 'deliver must not be called for NO_OUTPUT');
    assert.equal(res.detail?.digest, 'none');
  });

  it('(b) digest prints a report -> deliver called once with subject and body', async () => {
    const report = '*Rate-limit parser misses*\n\n*agy* × 1 — reason `other`\nAction: file as backlog.';
    const deliverCalls: { subject: string; body: string }[] = [];
    const deps: RateLimitInterpreterDeps = {
      runDigest: () => Promise.resolve(report),
      deliver: async (input) => { deliverCalls.push(input); },
      paHomeFn: () => dir,
    };
    const res = await runRateLimitInterpreterJob(makeCtx(), deps);
    assert.equal(deliverCalls.length, 1, 'deliver must be called once');
    assert.equal(deliverCalls[0].subject, 'Rate-limit retrospective');
    assert.equal(deliverCalls[0].body, report);
    assert.equal(res.detail?.digest, 'sent');
  });

  it('(c) digest runner throws -> detail.digest starts with "failed:", interpreter result preserved', async () => {
    await seedLedger(dir, [ledgerLine()]);
    const cap = askReturning('quota-daily', 'not_stated', 0.9);
    const deps: RateLimitInterpreterDeps = {
      runDigest: () => { throw new Error('digest python crashed'); },
      deliver: async () => {},
      paHomeFn: () => dir,
      configuredFn: () => true,
      nowFn: () => now,
      ask: cap.ask,
      isCoolingFn: async () => false,
      recordRateLimitFn: async () => {},
    };
    const res = await runRateLimitInterpreterJob(makeCtx(), deps);
    assert.ok(
      String(res.detail?.digest).startsWith('failed:'),
      `digest should start with "failed:", got: ${res.detail?.digest}`,
    );
    assert.equal(res.touched, 1, 'interpreter result must still be present');
    assert.equal(cap.calls.length, 1, 'ask was consumed before the digest threw');
  });

  it('(d) empty temp ledger -> TypeSafe ask never called', async () => {
    const cap = askReturning(null, null);
    const deliverCalls: { subject: string; body: string }[] = [];
    const deps: RateLimitInterpreterDeps = {
      runDigest: () => Promise.resolve('NO_OUTPUT'),
      deliver: async (input) => { deliverCalls.push(input); },
      paHomeFn: () => dir,
      configuredFn: () => true,
      nowFn: () => now,
      ask: cap.ask,
    };
    const res = await runRateLimitInterpreterJob(makeCtx(), deps);
    assert.equal(cap.calls.length, 0, 'ask must never be called with an empty ledger');
    assert.equal(deliverCalls.length, 0, 'deliver must not be called for NO_OUTPUT');
    assert.equal(res.detail?.digest, 'none');
    assert.equal(res.touched, 0);
  });
});
