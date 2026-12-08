import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_FRAMEWORK_REPO_NAME,
  isCanonicalFrameworkRepo,
  normalizeGitRemote,
  resolveGitWorkflowEnabled,
  resolveGitWorkflowCadence,
} from '../src/lib/git-cadence.js';
import { parseGitWorkflow } from '../src/config.js';

describe('normalizeGitRemote', () => {
  it('maps ssh, ssh://, https and git forms to host/owner/repo and strips .git', () => {
    assert.equal(normalizeGitRemote('git@github.com:owner/repo.git'), 'github.com/owner/repo');
    assert.equal(normalizeGitRemote('git@GitHub.com:Owner/Repo'), 'github.com/owner/repo');
    assert.equal(normalizeGitRemote('ssh://git@github.com/owner/repo.git'), 'github.com/owner/repo');
    assert.equal(normalizeGitRemote('https://github.com/owner/repo.git'), 'github.com/owner/repo');
    assert.equal(normalizeGitRemote('https://github.com/owner/repo/'), 'github.com/owner/repo');
    assert.equal(normalizeGitRemote('git://github.com/owner/repo.git'), 'github.com/owner/repo');
    // The canonical URL itself round-trips.
    assert.equal(normalizeGitRemote('https://github.com/example-owner/personal-agent-os.git'), 'github.com/example-owner/personal-agent-os');
  });

  it('recognizes the canonical repository under any owner, and nothing else', () => {
    assert.equal(CANONICAL_FRAMEWORK_REPO_NAME, 'personal-agent-os');
    assert.equal(isCanonicalFrameworkRepo('github.com/example-owner/personal-agent-os'), true);
    assert.equal(isCanonicalFrameworkRepo('github.com/someone-else/personal-agent-os'), true);
    assert.equal(isCanonicalFrameworkRepo('github.com/example-owner/their-pa'), false);
    assert.equal(isCanonicalFrameworkRepo('github.com/example-owner/personal-agent-os-extra'), false);
    assert.equal(isCanonicalFrameworkRepo('gitlab.com/example-owner/personal-agent-os'), false);
    assert.equal(isCanonicalFrameworkRepo('github.com/example-owner'), false);
  });

  it('returns null for a local path and an unknown scheme', () => {
    // KNOWN-BAD witness: a null-tolerant resolver that treats null as
    // canonical would disable every local-only repo.
    assert.equal(normalizeGitRemote('D:/repos/pa'), null);
    assert.equal(normalizeGitRemote('/srv/git/pa'), null);
    assert.equal(normalizeGitRemote('ftp://github.com/owner/repo'), null);
    assert.equal(normalizeGitRemote(''), null);
  });
});

describe('resolveGitWorkflowEnabled', () => {
  it('explicit false wins over an own-repo origin; explicit true wins over a canonical origin', () => {
    // KNOWN-BAD witness for "explicit false always wins": an auto-resolution
    // that overrides explicit values.
    const own = resolveGitWorkflowEnabled({ enabled: false }, 'git@github.com:someone/their-pa.git');
    assert.equal(own.enabled, false);
    const canonical = resolveGitWorkflowEnabled(
      { enabled: true },
      `https://github.com/example-owner/personal-agent-os.git`,
    );
    assert.equal(canonical.enabled, true);
    // Explicit true over a local (null-normalizing) origin also wins.
    assert.equal(resolveGitWorkflowEnabled({ enabled: true }, 'D:/local/path').enabled, true);
  });

  it('absent + own-repo origin = enabled; absent + canonical = disabled with the canonical reason; absent + null origin = enabled (legacy)', () => {
    const own = resolveGitWorkflowEnabled(undefined, 'git@github.com:someone/their-pa.git');
    assert.deepEqual(own, { enabled: true, reason: 'origin is your own repo/fork' });

    const canonical = resolveGitWorkflowEnabled(undefined, `https://github.com/example-owner/personal-agent-os`);
    assert.deepEqual(canonical, {
      enabled: false,
      reason: 'origin is the canonical framework repo; automatic commits stay off',
    });
    // Comparison is on normalizeGitRemote of BOTH sides — scp-form canonical matches too.
    const canonicalScp = resolveGitWorkflowEnabled(undefined, 'git@github.com:example-owner/personal-agent-os.git');
    assert.equal(canonicalScp.enabled, false);

    const noOrigin = resolveGitWorkflowEnabled(undefined, null);
    assert.deepEqual(noOrigin, { enabled: true, reason: 'no origin remote; legacy default' });
    // An unparseable origin reads the same legacy default (never canonical).
    const unparseable = resolveGitWorkflowEnabled(undefined, 'D:/local/only');
    assert.deepEqual(unparseable, { enabled: true, reason: 'no origin remote; legacy default' });
  });
});

describe('resolveGitWorkflowCadence', () => {
  it('returns the defaults and honors every override', () => {
    // No `reportThread` (retired 2026-11-18, strays wave): the report thread id
    // was a telegram-era routing artifact; the report posts to the resolved
    // alerts surface with no thread override.
    assert.deepEqual(resolveGitWorkflowCadence(undefined), {
      commit: 'end_of_day',
      report: 'quiet',
      push: false,
    });
    assert.deepEqual(resolveGitWorkflowCadence({ enabled: true }), {
      commit: 'end_of_day',
      report: 'quiet',
      push: false,
    });
    assert.deepEqual(
      resolveGitWorkflowCadence({ enabled: true, commit: 'manual', report: 'full' }),
      { commit: 'manual', report: 'full', push: false },
    );
  });

  it('push defaults false, explicit booleans pass through, and legacy junk is ignored end to end (pushcad 2026-11-18)', () => {
    // Default: a fresh install never auto-pushes (operator directive 2026-11-12 —
    // the daily cadence's push arm is the only scheduled pusher, and it is opt-in).
    assert.equal(resolveGitWorkflowCadence({ enabled: true, push: true }).push, true);
    assert.equal(resolveGitWorkflowCadence({ enabled: true, push: false }).push, false);
    // Legacy junk never reaches resolve: parseGitWorkflow drops a non-boolean
    // `push:` with a warn (pinned in git-guard.test.ts), so the resolved push is
    // the default false — a legacy row is ignored through the real pipeline.
    const legacy = parseGitWorkflow({ enabled: true, push: 'end_of_day' });
    assert.equal(resolveGitWorkflowCadence(legacy).push, false);
  });
});
