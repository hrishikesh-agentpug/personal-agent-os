import './test-env-guard.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classifyGeminiError } from '../src/rate-limits-gemini.js';
import { isRateLimited } from '../src/workers.js';

// ---------------------------------------------------------------------------
// classifyGeminiError — Rule A: agy Antigravity Google OAuth expiry
// (2026-09-27, app.log line 3709).
//
// The pinned specimen contains ALL of: `Authentication required`,
// `accounts.google.com/o/oauth2/auth`, `antigravity.google/oauth-callback`,
// `authentication timed out`, `authentication failed or timed out`. It carries
// no 429/403/Individual-quota marker, so it fell through every rule straight
// to null — no cooldown, silent retry loop. Rule A matches it on exact
// phrases only, per this classifier's no-loose-heuristics rule.
// ---------------------------------------------------------------------------

// Pinned specimen — byte-faithful to the 2026-09-27 log line 3709 forms:
// the redirect_uri carries the callback host URL-ENCODED (%2F, never a
// literal slash). A decoded-slash variant is covered as an extra positive
// below; the encoded form is the one production actually emits.
const AGY_OAUTH_EXPIRY_SPECIMEN = [
  'Waiting for authentication (timeout 60s)...',
  'Authentication required: visit https://accounts.google.com/o/oauth2/auth?client_id=antigravity&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback to re-authenticate.',
  'Polling for OAuth callback...',
  'authentication timed out waiting for callback.',
  'authentication failed or timed out after 60s.',
].join('\n');

describe('classifyGeminiError — agy OAuth expiry (Rule A)', () => {
  it('classifies the pinned OAuth-expiry specimen as auth-error with a 360-minute cooldown', () => {
    const result = classifyGeminiError(AGY_OAUTH_EXPIRY_SPECIMEN);
    assert.ok(result, 'the pinned agy OAuth-expiry specimen must classify, not return null');
    assert.equal(result!.classification, 'auth-error');
    assert.equal(result!.source, 'gemini-cli-text');
    assert.equal(result!.minutes, 360);
    assert.ok(result!.resetsAtIST);
    assert.ok(result!.raw && result!.raw.includes('Authentication required'));
  });

  it('no regression: the quota specimen still classifies as quota-exhausted', () => {
    const quota = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53h9m30s.';
    const result = classifyGeminiError(quota);
    assert.ok(result);
    assert.equal(result!.classification, 'quota-exhausted');
    assert.equal(result!.source, 'gemini-cli-text');
    assert.equal(result!.minutes, 1440, '53h9m exceeds the 24h cap');
  });

  it('negative twin: prose about oauth login flows without the callback host still returns null', () => {
    // Mentions oauth in prose but carries neither the exact
    // `antigravity.google/oauth-callback` host nor the expiry phrases —
    // must NOT classify, per the exact-phrase-only rule.
    assert.equal(
      classifyGeminiError('Discussing oauth login flows in prose without antigravity callback — the user asked how token refresh works in general.'),
      null,
    );
  });

  it('decoded-slash variant also classifies (robustness, not the production form)', () => {
    const decoded = AGY_OAUTH_EXPIRY_SPECIMEN.replace(
      'https%3A%2F%2Fantigravity.google%2Foauth-callback',
      'https://antigravity.google/oauth-callback',
    );
    const result = classifyGeminiError(decoded);
    assert.ok(result);
    assert.equal(result!.classification, 'auth-error');
    assert.equal(result!.minutes, 360);
  });

  it('guard: a 403 blob still classifies via Rule 0 (Rule A must not swallow it)', () => {
    // Rule A's condition requires the oauth-callback host, so a 403 blob
    // without it cannot overlap — it must reach Rule 0 unchanged.
    const forbidden = '{"error": {"code": 403, "status": "PERMISSION_DENIED", "message": "The caller does not have permission"}}';
    assert.ok(!/antigravity\.google\/oauth-callback/i.test(forbidden), 'guard specimen must not carry the Rule A host');
    const result = classifyGeminiError(forbidden);
    assert.ok(result);
    assert.equal(result!.classification, 'auth-error');
    assert.equal(result!.source, 'gemini-stderr');
    assert.equal(result!.minutes, 120);
  });
});

// ---------------------------------------------------------------------------
// isRateLimited gate seam (2026-09-28 follow-up fix).
//
// The verifier proved Rule A never fired live: isRateLimited (workers.ts)
// gates on rate_limit_patterns BEFORE classifyRateLimit is ever called, and
// agy's live patterns lacked any auth phrase — the classifier was
// unreachable. The agy-like config below mirrors the live
// ~/.pa/config.yaml AFTER the 2026-09-28 pattern additions; if the live
// patterns drift, update both sides together.
// ---------------------------------------------------------------------------

describe('isRateLimited gate seam — Rule A reachability', () => {
  // Minimal WorkerConfig mirroring the live config post-2026-09-28 fix.
  const agyLike = {
    name: 'agy',
    rate_limit_patterns: ['RESOURCE_EXHAUSTED', '429', 'Individual quota reached', 'Authentication required'],
  } as Parameters<typeof isRateLimited>[0];

  it('Test A: pinned OAuth-expiry specimen as error admits agy through the gate', () => {
    // agy scans result.error only (workers.ts) — the specimen arrives there.
    const result = isRateLimited(agyLike, { output: '', error: AGY_OAUTH_EXPIRY_SPECIMEN, exitCode: 1, success: false });
    assert.equal(result.hit, true, 'the pinned specimen must pass the isRateLimited gate, or Rule A is unreachable');
    assert.equal(result.pattern, 'Authentication required');
  });

  it('Test B: same specimen as output-only does NOT admit agy (error-channel-only)', () => {
    // Documents the error-channel-only behavior: agent stdout text alone
    // never trips the gate for agy.
    const result = isRateLimited(agyLike, { output: AGY_OAUTH_EXPIRY_SPECIMEN, error: '', exitCode: 1, success: false });
    assert.equal(result.hit, false, 'agy output text must NOT trigger the rate-limit gate');
  });
});
