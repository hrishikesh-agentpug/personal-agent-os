// WP-19 member half (SPEC §5.5, G19; Stage 1 WP-C, 2026-11-25): a member-role
// spawn must never carry the profile/framework root env. The dispatching
// process's ambient PA_PROFILE_ROOT / PA_FRAMEWORK_ROOT rides the worker-exec
// base-env spread and lands in the per-hop getEnv output via memberEnvBlanks
// (thread-brain-dispatch.ts), so both keys must be blanked like any other
// non-allowlisted key; unrelated keys are untouched and absent keys are not
// invented. The operator-spawn half of §5.5 (exporting the roots) is
// explicitly NOT built tonight — see RUNBOOK Stage 1 WP-C.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MEMBER_SECRET_ALLOWLIST, PERSONAL_ENV_KEYS, memberEnvBlanks } from '../src/lib/member-env.js';

describe('member env never carries the two-root profile env (WP-19 member half)', () => {
  const ROOTS = { PA_PROFILE_ROOT: '/tmp/pa-profile-root', PA_FRAMEWORK_ROOT: '/tmp/pa-framework-root' };

  it('MER1: the blank list contains both root keys, allowlisted for nobody', () => {
    for (const key of ['PA_PROFILE_ROOT', 'PA_FRAMEWORK_ROOT']) {
      assert.ok(PERSONAL_ENV_KEYS.includes(key), `${key} must be on the member blank list`);
      assert.equal(MEMBER_SECRET_ALLOWLIST.includes(key), false, `${key} must never be allowlisted for members`);
    }
  });

  it('MER2: ambient root env is blanked; allowlisted and unrelated keys are untouched', () => {
    const blanks = memberEnvBlanks(
      { ZHIPU_API_KEY: 'z', TAVILY_API_KEY: 't', COROS_PASSWORD: 'leak' },
      { ...ROOTS, ZHIPU_API_KEY: 'z', TAVILY_API_KEY: 't', PATH: '/bin:/usr/bin', PA_WORKER_CLI: 'zclaude' },
    );
    assert.equal(blanks.PA_PROFILE_ROOT, '');
    assert.equal(blanks.PA_FRAMEWORK_ROOT, '');
    assert.equal('ZHIPU_API_KEY' in blanks, false, 'allowlisted keys are never blanked');
    assert.equal('TAVILY_API_KEY' in blanks, false, 'allowlisted keys are never blanked');
    assert.equal('COROS_PASSWORD' in blanks, false, 'a personal key absent from the base env is not invented');
    assert.equal('PATH' in blanks, false, 'unrelated ambient keys must not be blanked');
    assert.equal('PA_WORKER_CLI' in blanks, false, 'unrelated ambient keys must not be blanked');
  });

  it('MER3: root keys absent from the dispatch env are not invented (no new empty vars on a clean host)', () => {
    const blanks = memberEnvBlanks({ ZHIPU_API_KEY: 'z' }, { PATH: '/bin' });
    assert.deepEqual(blanks, {});
    assert.equal('PA_PROFILE_ROOT' in blanks, false);
    assert.equal('PA_FRAMEWORK_ROOT' in blanks, false);
  });

  it('MER4: blanked set is exactly the present, non-allowlisted keys of the blank list', () => {
    const blanks = memberEnvBlanks(
      { ZHIPU_API_KEY: 'z', COROS_PASSWORD: 'leak' },
      { ...ROOTS, COROS_PASSWORD: 'leak', VOICE_INBOX_JWT_SECRET: 'jwt' },
    );
    assert.deepEqual(Object.keys(blanks).sort(), [
      'COROS_PASSWORD',
      'PA_FRAMEWORK_ROOT',
      'PA_PROFILE_ROOT',
      'VOICE_INBOX_JWT_SECRET',
    ]);
  });
});
