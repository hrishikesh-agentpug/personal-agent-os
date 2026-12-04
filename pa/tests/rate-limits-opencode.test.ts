import './test-env-guard.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'os';
import { join } from 'path';

const PA_HOME = join(tmpdir(), `rate-limits-opencode-test-${process.pid}`);
process.env.PA_HOME = PA_HOME;
process.env.PA_NOTIFY_DISABLED = '1';

import { classifyOpencodeError } from '../src/rate-limits-opencode.js';
import { DEFAULT_COOLDOWN_MINUTES, workerRateLimitFamily } from '../src/rate-limits.js';

describe('classifyOpencodeError', () => {
  it('returns null for empty or unrelated stderr', () => {
    assert.equal(classifyOpencodeError(''), null);
    assert.equal(classifyOpencodeError('some random error'), null);
    assert.equal(classifyOpencodeError('build succeeded with warnings'), null);
  });

  it('classifies the shared free-tier 429 with the bounded re-probe window', () => {
    const raw =
      'level=ERROR message="stream error" error.error="AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go"';
    const result = classifyOpencodeError(raw);
    assert.ok(result);
    assert.equal(result!.classification, 'free-tier-exhausted');
    assert.equal(result!.minutes, 120, '2h: bounded re-probe, not a 2-minute retry and not a full-day lockout');
    assert.equal(result!.source, 'opencode-text');
    assert.match(result!.raw ?? '', /Free usage limit/i);
  });

  it('opencode 2: the typed provider error carries retryAfterMs — use the exact window', () => {
    const result = classifyOpencodeError(
      'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models. retryAfterMs=53990000',
    );
    assert.ok(result);
    assert.equal(result!.classification, 'free-tier-exhausted');
    assert.equal(result!.minutes, 900, '53,990,000 ms rounds up to 900 minutes');
    assert.equal(result!.source, 'opencode-text');
  });

  it('recognizes the typed FreeUsageLimitError marker too', () => {
    const result = classifyOpencodeError('{"type":"error","error":{"type":"FreeUsageLimitError"}}');
    assert.equal(result?.classification, 'free-tier-exhausted');
    assert.equal(result?.minutes, 120);
  });

  it('a stated retry window wins over the generic class', () => {
    const result = classifyOpencodeError('Rate limited — retry after 45 seconds');
    assert.equal(result?.classification, 'quota-per-minute');
    assert.equal(result?.minutes, 1, '45s rounds up to 1 minute');
  });

  it('generic rate-limit text keeps the short default rest', () => {
    const result = classifyOpencodeError('429 Too Many Requests');
    assert.equal(result?.classification, 'unknown');
    assert.equal(result?.minutes, DEFAULT_COOLDOWN_MINUTES);
  });

  it('the opencode worker maps to its own rate-limit family', () => {
    assert.equal(workerRateLimitFamily('opencode'), 'opencode');
    // kilo keeps the unknown-worker default: its auto-free pool is a different
    // provider and its errors are not the opencode Console's.
    assert.equal(workerRateLimitFamily('kilo'), null);
  });
});
