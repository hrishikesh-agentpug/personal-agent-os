import './test-env-guard.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'os';
import { join } from 'path';

const PA_HOME = join(tmpdir(), `rate-limits-devin-test-${process.pid}`);
process.env.PA_HOME = PA_HOME;
process.env.PA_NOTIFY_DISABLED = '1';

import { classifyDevinError } from '../src/rate-limits-devin.js';
import { DEFAULT_COOLDOWN_MINUTES } from '../src/rate-limits.js';

describe('classifyDevinError', () => {
  it('returns null for empty or unrelated stderr', () => {
    assert.equal(classifyDevinError(''), null);
    assert.equal(classifyDevinError('some random error'), null);
    assert.equal(classifyDevinError('build succeeded with warnings'), null);
  });

  it('classifies "retry after N minutes" as quota-per-minute', () => {
    const result = classifyDevinError('Rate limit exceeded, please retry after 2 minutes');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 2);
    assert.equal(result!.source, 'devin-text');
  });

  it('classifies "retry in N min" as quota-per-minute', () => {
    const result = classifyDevinError('Rate limited — retry in 5 min');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 5);
  });

  it('classifies "retry after N seconds" as quota-per-minute (rounded up)', () => {
    const result = classifyDevinError('Rate limit hit, retry after 90 seconds');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 2);
  });

  it('classifies "retry after 30s" as 1 minute', () => {
    const result = classifyDevinError('Too many requests. Retry after 30s');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 1);
  });

  it('classifies bare "quota exceeded" as unknown with default cooldown', () => {
    const result = classifyDevinError('quota exceeded');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
    assert.equal(result!.source, 'devin-text');
  });

  // 2026-11-12 operator hotfix: the free-lane doctrine benches an exhausted
  // quota for 4 h (model-verdicts.sh, operator 2026-11-11) — the 6 h guess is
  // retired; every devin exhaustion bench is 240 minutes.
  it('classifies account-exhausted messages as account-exhausted (240 min = 4 h bench)', () => {
    const result = classifyDevinError('Insufficient balance or out of credits');
    assert.ok(result);
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240);
    assert.equal(result!.source, 'devin-text');
  });

  // 2026-11-12 incident fixture (REAL captured stderr, spawn-failed row
  // 2026-11-11T21:27Z + the 06:02/06:35 UTC refusals classified the same
  // minute): the refusal carries the gRPC enum AND "retryable": true — the
  // classifier must still land the terminal exhaustion class (the free-lane
  // 4 h bench), never a transient reading.
  const REAL_EXHAUSTED_STDERR = [
    'Error: Agent error: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.: {',
    '  "cognition.ai/errorKind": "resource_exhausted",',
    '  "cognition.ai/retryable": true',
    '}',
  ].join('\n');

  it('classifies the REAL full exhausted stderr (enum + retryable JSON tail) as a 4 h exhaustion', () => {
    const result = classifyDevinError(REAL_EXHAUSTED_STDERR);
    assert.ok(result, 'the real exhausted stderr must classify');
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240, 'free-lane doctrine: exhausted quota benches 4 h');
    assert.equal(result!.source, 'devin-text');
    assert.match(result!.raw ?? '', /quota has been exhausted/i);
  });

  // 2026-09-19 production incident: devin's real weekly-quota stderr is
  // "Error: Agent error: Your weekly usage quota has been exhausted. Visit
  // https://app.devin.ai/settings/…" — config.yaml's rate_limit_patterns were
  // extended to match it, but classifyDevinError had no marker, so every
  // dispatch fell to 'no-session-evidence' and no cooldown was ever written.
  it('classifies the real "weekly usage quota has been exhausted" text as account-exhausted', () => {
    const result = classifyDevinError(
      'Error: Agent error: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage'
    );
    assert.ok(result, 'weekly-quota text already classified (2026-09-21 fix); the bench scope was the gap');
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240);
    assert.equal(result!.source, 'devin-text');
    assert.match(result!.raw ?? '', /quota has been exhausted/i);
  });

  it('classifies bare "quota exhausted" as account-exhausted', () => {
    const result = classifyDevinError('quota exhausted — try again next week');
    assert.ok(result);
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240);
  });

  it('classifies the gRPC "resource_exhausted" enum as account-exhausted', () => {
    const result = classifyDevinError('upstream error: RESOURCE_EXHAUSTED while calling Codeium');
    assert.ok(result);
    assert.equal(result!.classification, 'account-exhausted');
    assert.equal(result!.minutes, 240);
    const lower = classifyDevinError('error status: resource_exhausted');
    assert.ok(lower);
    assert.equal(lower!.classification, 'account-exhausted');
  });

  it('lets an explicit retry window beat the bare RESOURCE_EXHAUSTED enum', () => {
    // The gRPC enum is ambiguous — it also surfaces on self-healing
    // per-minute quota hits. A stated retry window must win, or a transient
    // 429 would bench devin for 6 h and page a false account-exhausted alert.
    const result = classifyDevinError('RESOURCE_EXHAUSTED: retry after 5 minutes');
    assert.ok(result);
    assert.equal(result!.classification, 'quota-per-minute');
    assert.equal(result!.minutes, 5);
    const lower = classifyDevinError('gRPC status resource_exhausted, retry in 120s');
    assert.ok(lower);
    assert.equal(lower!.classification, 'quota-per-minute');
    assert.equal(lower!.minutes, 2);
  });

  it('still classifies "quota exceeded" (transient) as unknown, not account-exhausted', () => {
    const result = classifyDevinError('quota exceeded');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
  });

  it('classifies bare "rate limit" as unknown with default cooldown', () => {
    const result = classifyDevinError('rate limit: try again later');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
    assert.equal(result!.source, 'devin-text');
  });

  it('classifies HTTP 429 as unknown with default cooldown', () => {
    const result = classifyDevinError('429 Too Many Requests');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
    assert.equal(result!.source, 'devin-text');
  });

  it('classifies usage limit as unknown with default cooldown', () => {
    const result = classifyDevinError('usage limit reached for this session');
    assert.ok(result);
    assert.equal(result!.classification, 'unknown');
    assert.equal(result!.minutes, DEFAULT_COOLDOWN_MINUTES);
  });
});
