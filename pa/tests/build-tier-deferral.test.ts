/**
 * WP-J build-tier deferral policy (operator directive, 2026-11-05 —
 * plans/2026-11-05-uniform-lane-lines-briefs/WP-J-build-tier-deferral-policy.md).
 *
 * The 2×3 matrix (serving tier ∈ build vs not × deferral shape ∈
 * external / business-time / pure-timer), each direction, over the REAL
 * validators:
 *   - classifyDeferralShape (the deterministic regex-shape classifier);
 *   - validateWatchInput's `servingTier` extension (the lane watch_job PA_META
 *     arming seam) — pure-timer REFUSED on a build tier with the exact
 *     contract guidance, external/business-time allowed, ambiguous fails open
 *     with the `ambiguousDeferral` flag;
 *   - addWatchJob refusing end-to-end on the refused shape;
 *   - logAmbiguousDeferral writing ONE rules-violations.jsonl row;
 *   - interactive/CLI arms (no servingTier) untouched.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, cleanup } from './helpers.js';
import { resetRedactCache } from '../src/lib/redact.js';
import type { WatchInput } from '../src/lib/watch-jobs.js';

const T0 = Date.parse('2026-08-31T00:00:00.000Z');

const absPath = (name: string) => join(tmpdir(), 'wpj-fixtures', name);

function baseSource(): WatchInput['source'] {
  return { kind: 'pa_meta', chatId: '12345', threadId: 0, refId: null };
}

function watchInput(description: string, servingTier?: string): WatchInput {
  return {
    description,
    check: { type: 'file_exists', path: absPath('done.marker') },
    source: baseSource(),
    ...(servingTier !== undefined ? { servingTier } : {}),
  } as WatchInput;
}

describe('build-tier deferral policy (WP-J)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    resetRedactCache();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  // ------------------------------------------------------------------
  // The deterministic classifier
  // ------------------------------------------------------------------

  describe('classifyDeferralShape', () => {
    it('external: claim / credential / provider / path evidence wins', async () => {
      const { classifyDeferralShape } = await import('../src/lib/build-tier-deferral.js');
      assert.equal(classifyDeferralShape('pa claims shows app.js as free'), 'external');
      assert.equal(classifyDeferralShape('the credential wait completes'), 'external');
      assert.equal(classifyDeferralShape('the CI build on github turns green'), 'external');
      assert.equal(classifyDeferralShape(`the marker file ${absPath('done.marker')} appears`), 'external');
      assert.equal(classifyDeferralShape('claim cr-0123abcd1234 is released'), 'external');
    });

    it('business-time: absolute instants and named schedules', async () => {
      const { classifyDeferralShape } = await import('../src/lib/build-tier-deferral.js');
      assert.equal(classifyDeferralShape('the nightly deadline at 21:30 has passed'), 'business-time');
      // "reset" is provider evidence too — external wins the label, but BOTH
      // classes are allowed, so the precedence never flips an arm to refusal.
      assert.equal(classifyDeferralShape('the provider states a reset at 2026-11-06'), 'external');
      assert.equal(classifyDeferralShape('check daily after 9am'), 'business-time');
    });

    it('pure-timer: a bare relative delay with no external reference', async () => {
      const { classifyDeferralShape } = await import('../src/lib/build-tier-deferral.js');
      assert.equal(classifyDeferralShape('check again in an hour'), 'pure-timer');
      assert.equal(classifyDeferralShape('check in ~30 minutes'), 'pure-timer');
      assert.equal(classifyDeferralShape("I'll look again later"), 'pure-timer');
      assert.equal(classifyDeferralShape('try again after a while'), 'pure-timer');
    });

    it('ambiguous: condition-shaped but not deterministically classifiable', async () => {
      const { classifyDeferralShape } = await import('../src/lib/build-tier-deferral.js');
      assert.equal(classifyDeferralShape('the design doc settles it'), 'ambiguous');
    });

    it('PRECEDENCE: a timer phrase plus an external reference classifies external, never pure-timer', async () => {
      const { classifyDeferralShape } = await import('../src/lib/build-tier-deferral.js');
      assert.equal(classifyDeferralShape('check the claims again in an hour'), 'external');
      assert.equal(classifyDeferralShape('re-check in 30 minutes whether the nightly deadline passed'), 'business-time');
    });
  });

  // ------------------------------------------------------------------
  // The 2×3 matrix over the REAL watch_job arming validator
  // ------------------------------------------------------------------

  describe('validateWatchInput servingTier — the 2×3 matrix', () => {
    it('build tiers REFUSE the pure-timer shape with the exact contract guidance', async () => {
      const { validateWatchInput } = await import('../src/lib/watch-jobs.js');
      const { BUILD_TIER_DEFERRAL_REFUSAL } = await import('../src/lib/build-tier-deferral.js');
      for (const tier of ['rich_toolchain', 'deep_reasoning']) {
        const r = validateWatchInput(watchInput('check again in an hour', tier), T0);
        assert.equal(r.ok, false, `tier ${tier} must refuse`);
        assert.equal((r as { ok: false; error: string }).error, BUILD_TIER_DEFERRAL_REFUSAL);
        assert.ok(
          (r as { ok: false; error: string }).error.includes('bind the lane instead of deferring on a timer'),
          'the refusal names the lane-binding alternative',
        );
      }
    });

    it('build tiers ALLOW the external and business-time shapes', async () => {
      const { validateWatchInput } = await import('../src/lib/watch-jobs.js');
      for (const tier of ['rich_toolchain', 'deep_reasoning']) {
        for (const description of [
          'pa claims shows app.js as free — the claims file is the observable state',
          'the nightly deadline at 21:30 — the marker file is the record',
        ]) {
          const r = validateWatchInput(watchInput(description, tier), T0);
          assert.equal(r.ok, true, `tier ${tier} must allow: ${description}`);
          assert.equal((r as { ambiguousDeferral?: boolean }).ambiguousDeferral, undefined);
        }
      }
    });

    it('non-build tiers and interactive arms are UNTOUCHED — even the pure-timer shape', async () => {
      const { validateWatchInput } = await import('../src/lib/watch-jobs.js');
      for (const tier of ['standard', 'quick_lookup', undefined]) {
        const r = validateWatchInput(watchInput('check again in an hour', tier), T0);
        assert.equal(r.ok, true, `tier ${String(tier)} must not bind the policy`);
        assert.equal((r as { ambiguousDeferral?: boolean }).ambiguousDeferral, undefined);
      }
    });

    it('ambiguous shape on a build tier FAILS OPEN with the violations flag', async () => {
      const { validateWatchInput } = await import('../src/lib/watch-jobs.js');
      const r = validateWatchInput(watchInput('the design doc settles it', 'rich_toolchain'), T0);
      assert.equal(r.ok, true, 'ambiguous must fail open');
      assert.equal((r as { ambiguousDeferral?: boolean }).ambiguousDeferral, true, 'the caller logs the row');
    });

    it('addWatchJob refuses end-to-end on the refused shape (the real arming path)', async () => {
      const { addWatchJob } = await import('../src/lib/watch-jobs.js');
      const reg = await addWatchJob(watchInput('check again in an hour', 'rich_toolchain'), T0);
      assert.equal(reg.ok, false);
      assert.ok((reg as { ok: false; error: string }).error.includes('bind the lane'));
    });
  });

  // ------------------------------------------------------------------
  // The violations writer (critic pattern)
  // ------------------------------------------------------------------

  describe('logAmbiguousDeferral', () => {
    it('writes exactly ONE rules-violations.jsonl row in the critic record shape', async () => {
      const { logAmbiguousDeferral } = await import('../src/lib/build-tier-deferral.js');
      logAmbiguousDeferral({
        seam: 'watch_job',
        tier: 'rich_toolchain',
        text: 'the design doc settles it',
        chatId: '0',
        threadId: 7,
      });
      const p = join(dir, 'rules-violations.jsonl');
      assert.ok(existsSync(p), 'the violations file exists');
      const rows = readFileSync(p, 'utf8').split('\n').filter((l) => l.trim());
      assert.equal(rows.length, 1, 'exactly one row');
      const row = JSON.parse(rows[0]);
      assert.equal(row.rule_id, 'build-tier-deferral');
      assert.equal(row.rule_key, 'ambiguous-condition-shape');
      assert.equal(row.check_kind, 'ambiguous_deferral');
      assert.equal(row.seam, 'watch_job');
      assert.equal(row.tier, 'rich_toolchain');
      assert.equal(row.chat_id, '0');
      assert.equal(row.thread_id, 7);
      assert.ok(String(row.excerpt).includes('design doc'));
    });

    it('never throws on a hostile PA_HOME (log-only)', async () => {
      const { logAmbiguousDeferral } = await import('../src/lib/build-tier-deferral.js');
      process.env.PA_HOME = join(dir, 'does-not-exist', 'nested');
      try {
        assert.doesNotThrow(() =>
          logAmbiguousDeferral({ seam: 'condition_resume', tier: 'deep_reasoning', text: 'x' }),
        );
      } finally {
        process.env.PA_HOME = dir;
      }
    });
  });
});
