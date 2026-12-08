import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { executeRollbackFlag, gitRevertPreservingChurn } from '../src/lib/rollback-exec.js';
import { gitRevertPreservingChurn as gitRevertReexported } from '../src/self-improver.js';
import { GIT_WORKFLOW_RESOURCE, GIT_LOCK_WAIT_MS } from '../src/code-fixer.js';
import type { BlackboardLockClient } from '../src/code-fixer.js';
import { exclusiveLockKey } from '../src/commands/run.js';
import { createTempPaHome, createTempDraft, createTempConfig, cleanup } from './helpers.js';
import { readFile, mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { computeFingerprint } from '../src/drafts.js';
import { appendAuditRecord } from '../src/lib/improvement-audit.js';
import type { DraftMeta } from '../src/types.js';
import type { RollbackFlag } from '../src/failure-analyzer.js';

// ---------------------------------------------------------------------------
// Refactor witness (2026-09-28 approval wave, WP-2): executeRollbackFlag's
// per-kind bodies are byte-identical to the originals that lived inside
// self-improver.ts's rollback() (now moved to lib/rollback-exec.ts). These
// tests drive executeRollbackFlag directly with the same mocked execFn /
// blackboardFn shapes the rollback() tests use, and assert the same effects.
// ---------------------------------------------------------------------------

interface LockFakeState {
  acquireCalls: Array<{ resource: string; agent: string; pid: number; timeoutMs?: number }>;
  releaseCalls: number;
  held: boolean;
}

function makeLockFake(opts: { acquire?: boolean } = {}): { bb: BlackboardLockClient; state: LockFakeState } {
  const state: LockFakeState = { acquireCalls: [], releaseCalls: 0, held: false };
  const bb: BlackboardLockClient = {
    acquireLock: async (resource: string, agent: string, pid: number, timeoutMs?: number) => {
      state.acquireCalls.push({ resource, agent, pid, timeoutMs });
      const acquired = opts.acquire !== false;
      if (acquired) state.held = true;
      return acquired;
    },
    updateHeartbeat: async () => true,
    releaseLock: async () => {
      state.releaseCalls++;
      state.held = false;
    },
  };
  return { bb, state };
}

const gitGuardFn = async () => ({ allowed: true, reason: 'test double' } as const);

/** Minimal spawn double for the operator path's detached push-skill spawn — records the
 *  launch args, exposes .on (a no-op) and .unref like the real ChildProcess. */
function makeSpawnDouble() {
  const calls: Array<{ command: string; args: string[]; opts: Record<string, unknown> }> = [];
  const fn = ((command: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ command, args, opts });
    return { on: () => {}, unref: () => {} };
  }) as unknown as typeof import('child_process').spawn;
  return { fn, calls };
}

function gitRevertFlag(): RollbackFlag {
  return {
    kind: 'git-revert',
    skillName: 'coding-dirs-update',
    draftName: 'coding-dirs-update-fix',
    commitHash: 'abc1234',
  };
}

async function seedDraft(dir: string): Promise<void> {
  await createTempDraft(dir, 'coding-dirs-update-fix', 'Trigger record.', {
    proposed_at: new Date().toISOString(),
    reason: 'coding-dirs-update failing.',
    source_turns: [],
    status: 'rejected_auto',
    fingerprint: computeFingerprint('coding-dirs-update-fix', 'x'),
      source_type: 'failure',
      target_skill: 'coding-dirs-update',
    });
}

async function readAuditRecords(dir: string): Promise<any[]> {
  try {
    const raw = await readFile(join(dir, 'self-improver-audit.jsonl'), 'utf8');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

describe('executeRollbackFlag — restore kind (refactor witness)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    await createTempConfig(dir, []);
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('copies the backup over the target and marks the draft rejected_post_rollback', async () => {
    await seedDraft(dir);
    const backupPath = join(dir, 'skill-drafts', 'coding-dirs-update-fix', 'target-backup.skill.md');
    await mkdir(join(dir, 'skill-drafts', 'coding-dirs-update-fix'), { recursive: true });
    await writeFile(backupPath, 'original skill body', 'utf8');
    await mkdir(join(dir, 'skills', 'coding-dirs-update'), { recursive: true });
    await writeFile(join(dir, 'skills', 'coding-dirs-update', 'skill.md'), 'broken fixed body', 'utf8');

    const result = await executeRollbackFlag(
      { kind: 'restore', skillName: 'coding-dirs-update', draftName: 'coding-dirs-update-fix' },
      { execFn: async () => ({ stdout: '', stderr: '' }), gitGuardFn },
    );

    assert.equal(result.kind, 'restore');
    // The backup was copied over the target — byte-identical to the original restore body.
    assert.equal(await readFile(join(dir, 'skills', 'coding-dirs-update', 'skill.md'), 'utf8'), 'original skill body');
    const meta: DraftMeta = JSON.parse(
      await readFile(join(dir, 'skill-drafts', 'coding-dirs-update-fix', 'draft.meta.json'), 'utf8'),
    );
    assert.equal(meta.status, 'rejected_post_rollback');
  });
});

describe('executeRollbackFlag — delete kind (refactor witness)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    await createTempConfig(dir, []);
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('removes the skill dir and marks the draft rejected_post_rollback', async () => {
    await seedDraft(dir);
    await mkdir(join(dir, 'skills', 'new-skill'), { recursive: true });
    await writeFile(join(dir, 'skills', 'new-skill', 'skill.md'), 'deployed', 'utf8');

    const result = await executeRollbackFlag(
      { kind: 'delete', skillName: 'new-skill', draftName: 'coding-dirs-update-fix' },
      { execFn: async () => ({ stdout: '', stderr: '' }), gitGuardFn },
    );

    assert.equal(result.kind, 'delete');
    // The skill dir is gone — byte-identical to the original delete body.
    await assert.rejects(() => readFile(join(dir, 'skills', 'new-skill', 'skill.md'), 'utf8'));
    const meta: DraftMeta = JSON.parse(
      await readFile(join(dir, 'skill-drafts', 'coding-dirs-update-fix', 'draft.meta.json'), 'utf8'),
    );
    assert.equal(meta.status, 'rejected_post_rollback');
  });
});

describe('executeRollbackFlag — git-revert kind (refactor witness)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    await createTempConfig(dir, []);
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('runs guard + local revert + markDraftMeta, and computes needsRebuild from files_changed — no push on the default (nightly) path', async () => {
    await seedDraft(dir);
    // The original fix's audit record carries files_changed — executeRollbackFlag
    // reads it to decide needsRebuild (no extra git call).
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'coding-dirs-update-fix', source_type: 'failure',
      target_skill: 'coding-dirs-update', action: 'applied-code-fix', risk_flags: [],
      reason: 'x', commit_hash: 'abc1234',
      files_changed: ['projects/telegram-bot/src/logic.ts'],
    });
    const cmds: string[] = [];
    const result = await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
    });

    assert.equal(result.kind, 'git-revert');
    assert.equal(result.revertCommitHash, 'def5678');
    assert.equal(result.needsRebuild, true, 'a bot-source file_changed must set needsRebuild');
    // The same git command sequence as the original git-revert body — MINUS the push
    // (2026-10-28 one-pusher directive: the in-run path commits locally; the nightly
    // push cadence carries the commit).
    assert.ok(cmds.some((c) => c.includes('git revert -n abc1234')), `expected a git revert, got: ${cmds.join(' | ')}`);
    assert.ok(cmds.some((c) => c.includes('commit --no-edit')), 'expected the staged revert to be committed');
    assert.ok(!cmds.some((c) => c.includes('git push')), `no git push may issue on the nightly path, got: ${cmds.join(' | ')}`);
    const meta: DraftMeta = JSON.parse(
      await readFile(join(dir, 'skill-drafts', 'coding-dirs-update-fix', 'draft.meta.json'), 'utf8'),
    );
    assert.equal(meta.status, 'rejected_post_rollback');
  });

  it('needsRebuild is false when the reverted fix touched only non-framework code', async () => {
    await seedDraft(dir);
    await appendAuditRecord({
      ts: new Date().toISOString(), draft: 'coding-dirs-update-fix', source_type: 'failure',
      target_skill: 'coding-dirs-update', action: 'applied-code-fix', risk_flags: [],
      reason: 'x', commit_hash: 'abc1234',
      files_changed: ['projects/coding-dirs-updater/script.py'],
    });
    const result = await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => ({ stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' }),
      gitGuardFn,
    });
    assert.equal(result.needsRebuild, false);
  });

  it('throws when the flag carries no commit hash', async () => {
    await assert.rejects(
      () => executeRollbackFlag(
        { kind: 'git-revert', skillName: 'x', draftName: 'x-fix' },
        { execFn: async () => ({ stdout: '', stderr: '' }), gitGuardFn },
      ),
      /no commit hash/,
    );
  });

  it('throws "git workflow not allowed" when the guard refuses — before ANY git command (AI-295 order pin)', async () => {
    const cmds: string[] = [];
    await assert.rejects(
      () => executeRollbackFlag(gitRevertFlag(), {
        execFn: async (cmd: string) => { cmds.push(cmd); return { stdout: '', stderr: '' }; },
        gitGuardFn: async () => ({ allowed: false, reason: 'git_workflow.enabled is false' } as const),
      }),
      /git workflow not allowed/,
    );
    assert.ok(!cmds.some((c) => c.includes('revert -n')), `the guard must precede the revert, got: ${cmds.join(' | ')}`);
  });

  it('throws "refusing to revert" when the tree carries overlapping WIP', async () => {
    await seedDraft(dir);
    await assert.rejects(
      () => executeRollbackFlag(gitRevertFlag(), {
        execFn: async (cmd: string) => {
          if (cmd.includes('diff-tree')) return { stdout: 'projects/coding-dirs-updater/script.py\n', stderr: '' };
          if (cmd === 'git status --porcelain') return { stdout: ' M projects/coding-dirs-updater/script.py\n', stderr: '' };
          return { stdout: '', stderr: '' };
        },
        gitGuardFn,
      }),
      /refusing to revert/,
    );
  });
});

// AI-295 (WB-212): the git-revert rollback assumed a pushable origin. The push
// happens AFTER the revert, so an origin-less repo used to revert, then fail
// the push — a local-only revert recorded as rollback-failed. The origin probe
// is a PRE-FLIGHT fail-close gate on the OPERATOR path only (2026-10-28): that
// path's ride to origin is the detached `pa run push` spawn, so the probe can
// no longer prove the push will succeed — only that it is structurally
// possible, which is what it fail-closes on (an origin-less repo would strand
// the revert local-only with no push-skill spawn coming). On the nightly in-run
// path there is no push here at all, so the probe does NOT run there.
describe('executeRollbackFlag — origin pre-flight (AI-295, operator path only since 2026-10-28)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    await createTempConfig(dir, []);
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('operator path: a missing origin remote fails closed BEFORE any revert — manual revert required', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    const { fn: spawnFn } = makeSpawnDouble();
    await assert.rejects(
      () => executeRollbackFlag(gitRevertFlag(), {
        execFn: async (cmd: string) => {
          cmds.push(cmd);
          if (cmd === 'git remote get-url origin') throw new Error('fatal: no origin remote');
          return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
        },
        gitGuardFn,
        pushMode: 'spawn-push-skill',
        spawnFn,
        repoRootFn: async () => dir,
      }),
      /origin/,
    );
    assert.ok(!cmds.some((c) => c.includes('revert -n')), `no revert may precede the origin probe, got: ${cmds.join(' | ')}`);
    const meta: DraftMeta = JSON.parse(
      await readFile(join(dir, 'skill-drafts', 'coding-dirs-update-fix', 'draft.meta.json'), 'utf8'),
    );
    assert.equal(meta.status, 'rejected_auto', 'a failed pre-flight must not mark the draft rolled back');
  });

  it('operator path: pre-flight order pin: workflow guard → origin probe → git revert -n', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    const { fn: spawnFn, calls: spawnCalls } = makeSpawnDouble();
    await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        if (cmd === 'git remote get-url origin') return { stdout: 'https://github.com/example/repo.git', stderr: '' };
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
      pushMode: 'spawn-push-skill',
      spawnFn,
      repoRootFn: async () => dir,
    });
    const probeIdx = cmds.indexOf('git remote get-url origin');
    const revertIdx = cmds.findIndex((c) => c.includes('revert -n'));
    assert.ok(probeIdx >= 0, `the origin probe must run, got: ${cmds.join(' | ')}`);
    assert.ok(revertIdx > probeIdx, `the probe must precede the revert, got: ${cmds.join(' | ')}`);
    assert.equal(spawnCalls.length, 1, 'the operator path spawns the push skill after the revert');
  });

  it('nightly path: NO origin probe — an origin-less repo can revert locally (pre-flight removal witness)', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    const result = await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        if (cmd === 'git remote get-url origin') throw new Error('fatal: no origin remote');
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
    });
    assert.ok(!cmds.some((c) => c === 'git remote get-url origin'), `no origin probe may run on the nightly path, got: ${cmds.join(' | ')}`);
    assert.ok(cmds.some((c) => c.includes('revert -n')), 'the revert must proceed locally despite no origin');
    assert.equal(result.revertCommitHash, 'def5678');
  });
});

// 2026-10-28 one-pusher directive: exactly ONE scheduled pusher exists (the
// daily cadence's push arm); the operator-decision revert still spawns `pa run push`
// (R3). These are the split's can-fail proofs — each
// discriminates between the two callers rather than one path silently swallowing both.
describe('executeRollbackFlag — push discipline (2026-10-28 one-pusher directive)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    await createTempConfig(dir, []);
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('PROOF 1a: nightly in-run path (default) issues NO git push while revert + commit still run', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    const { fn: spawnFn, calls: spawnCalls } = makeSpawnDouble();
    await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
      spawnFn,
      repoRootFn: async () => dir,
    });
    assert.ok(cmds.some((c) => c.includes('git revert -n abc1234')), `expected a revert, got: ${cmds.join(' | ')}`);
    assert.ok(cmds.some((c) => c.includes('commit --no-edit')), 'the revert must still commit locally');
    assert.ok(!cmds.some((c) => c.includes('git push')), `no git push may issue on the nightly path, got: ${cmds.join(' | ')}`);
    assert.equal(spawnCalls.length, 0, 'no push-skill spawn on the nightly path');
  });

  it('PROOF 1b+2: operator path spawns `pa run push` — never a raw `git push`', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    const { fn: spawnFn, calls: spawnCalls } = makeSpawnDouble();
    await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        if (cmd === 'git remote get-url origin') return { stdout: 'https://github.com/example/repo.git', stderr: '' };
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
      pushMode: 'spawn-push-skill',
      spawnFn,
      repoRootFn: async () => dir,
    });
    // Flipping the caller DID change behaviour — the split discriminates.
    assert.equal(spawnCalls.length, 1, 'the operator path must spawn the push skill');
    const call = spawnCalls[0];
    assert.equal(call.command, process.execPath, 'the push skill runs under node');
    assert.ok(call.args.some((a) => a.replaceAll('\\', '/').endsWith('bin/pa.js')), `expected the real pa entry point, got: ${call.args.join(' ')}`);
    assert.equal(call.args[call.args.length - 2], 'run');
    assert.equal(call.args[call.args.length - 1], 'push');
    assert.equal(call.opts.detached, true, 'the push skill spawns detached (it needs the git-workflow lock the caller holds)');
    assert.equal(call.opts.windowsHide, true);
    assert.equal(call.opts.stdio, 'ignore');
    assert.ok(!cmds.some((c) => c.startsWith('git push')), `no RAW git push may issue on the operator path, got: ${cmds.join(' | ')}`);
  });

  it('O2 non-degenerate map: the operator path never spawns `pa run push` - it spawns the framework backup flow, probing the private remote', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    const { fn: spawnFn, calls: spawnCalls } = makeSpawnDouble();
    await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : 'https://example.invalid/r.git', stderr: '' };
      },
      gitGuardFn,
      pushMode: 'spawn-push-skill',
      spawnFn,
      repoRootFn: async () => dir,
      refsFn: async () => ({ degenerate: false, privateRemote: 'private' }),
    });
    assert.ok(cmds.includes('git remote get-url private'), `the PRIVATE remote is probed, got: ${cmds.join(' | ')}`);
    assert.ok(!cmds.includes('git remote get-url origin'), 'origin is not probed on a non-degenerate map');
    assert.equal(spawnCalls.length, 1);
    const norm = spawnCalls[0].args.map((a) => a.replaceAll('\\', '/'));
    assert.ok(norm[0].endsWith('pa/scripts/push-cadence.mjs'), norm.join(' '));
    assert.deepEqual(norm.slice(1), ['--repo', 'framework', '--flow', 'backup', '--force']);
    assert.ok(!norm.includes('push'), 'never `pa run push` on a non-degenerate map');
    assert.equal(spawnCalls[0].opts.detached, true);
  });

  it('O2 non-degenerate map: a missing private remote fails closed before any revert', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    const { fn: spawnFn, calls: spawnCalls } = makeSpawnDouble();
    await assert.rejects(
      () => executeRollbackFlag(gitRevertFlag(), {
        execFn: async (cmd: string) => {
          cmds.push(cmd);
          if (cmd === 'git remote get-url private') throw new Error('fatal: no such remote');
          return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
        },
        gitGuardFn,
        pushMode: 'spawn-push-skill',
        spawnFn,
        repoRootFn: async () => dir,
        refsFn: async () => ({ degenerate: false, privateRemote: 'private' }),
      }),
      /private remote is missing/,
    );
    assert.ok(!cmds.some((c) => c.includes('revert -n')));
    assert.equal(spawnCalls.length, 0);
  });

  it('PROOF 3: `git commit` is issued on BOTH paths — the revert stays revert-able', async () => {
    await seedDraft(dir);
    const nightlyCmds: string[] = [];
    await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        nightlyCmds.push(cmd);
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
    });
    assert.ok(nightlyCmds.some((c) => c.includes('commit --no-edit')), 'nightly path must commit locally');

    const operatorCmds: string[] = [];
    const { fn: spawnFn } = makeSpawnDouble();
    await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        operatorCmds.push(cmd);
        if (cmd === 'git remote get-url origin') return { stdout: 'https://github.com/example/repo.git', stderr: '' };
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
      pushMode: 'spawn-push-skill',
      spawnFn,
      repoRootFn: async () => dir,
    });
    assert.ok(operatorCmds.some((c) => c.includes('commit --no-edit')), 'operator path must commit locally');
  });
});

describe('gitRevertPreservingChurn re-export (refactor witness)', () => {
  it('is re-exported from self-improver.ts as the same function', () => {
    assert.equal(gitRevertReexported, gitRevertPreservingChurn);
  });
});

// AI-357 (backlog-clear WP5): TOCTOU re-check before `git revert -n`, and the entry sweep
// that clears a leftover revert sequencer + conflicted tree from a process that died mid-revert.
describe('gitRevertPreservingChurn — TOCTOU re-check (AI-357 T1)', () => {
  it('a dirty overlapping path appearing AFTER the first status check refuses, never reverts, and pops the churn stash', async () => {
    const cmds: string[] = [];
    let plainStatusCalls = 0;
    await assert.rejects(
      () => gitRevertPreservingChurn('abc1234', async (cmd: string) => {
        cmds.push(cmd);
        if (cmd.includes('diff-tree')) return { stdout: 'pa/src/foo.ts\n', stderr: '' };
        if (cmd === 'git status --porcelain') {
          plainStatusCalls++;
          // First check clean; the second (new) check sees the overlapping edit.
          return { stdout: plainStatusCalls === 1 ? '' : ' M pa/src/foo.ts\n', stderr: '' };
        }
        // churnIsDirty probe (pathspec-scoped status) -> churn present so a stash is taken.
        if (cmd.startsWith('git status --porcelain --')) return { stdout: ' M pa/data/profile.json\n', stderr: '' };
        return { stdout: '', stderr: '' };
      }),
      /overlapping the condemned commit/,
    );
    assert.equal(plainStatusCalls, 2, 'the overlap check must run twice');
    assert.ok(cmds.some((c) => c.startsWith('git stash push')), `churn must have been stashed, got: ${cmds.join(' | ')}`);
    assert.ok(!cmds.some((c) => c.includes('revert -n')), `git revert -n must never run, got: ${cmds.join(' | ')}`);
    assert.ok(cmds.includes('git stash pop'), `the churn stash must be popped before throwing, got: ${cmds.join(' | ')}`);
  });
});

describe('executeRollbackFlag — entry sweep of a leftover revert (AI-357 T2/T3)', () => {
  let dir: string;
  let seqDir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    await createTempConfig(dir, []);
    seqDir = join(dir, 'fake-git', 'sequencer');
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('T2: sequencer + UU/AA rows -> revert --quit then scoped checkout of exactly those paths, then the normal revert proceeds', async () => {
    await seedDraft(dir);
    await mkdir(seqDir, { recursive: true });
    const cmds: string[] = [];
    let swept = false;
    const result = await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        if (cmd === 'git rev-parse --git-path sequencer') return { stdout: seqDir + '\n', stderr: '' };
        if (cmd.startsWith('git checkout -f HEAD --')) swept = true;
        if (cmd === 'git status --porcelain') {
          return { stdout: swept ? '' : 'UU pa/src/a.ts\nAA pa/src/b.ts\n M pa/src/unrelated.ts\n', stderr: '' };
        }
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
    });
    assert.equal(result.revertCommitHash, 'def5678');
    const quitIdx = cmds.indexOf('git revert --quit');
    const coIdx = cmds.findIndex((c) => c.startsWith('git checkout -f HEAD --'));
    const revertIdx = cmds.findIndex((c) => c.startsWith('git revert -n'));
    assert.ok(quitIdx >= 0 && coIdx > quitIdx, `quit then checkout expected, got: ${cmds.join(' | ')}`);
    assert.equal(cmds[coIdx], 'git checkout -f HEAD -- pa/src/a.ts pa/src/b.ts', 'checkout must be scoped to exactly the unmerged paths');
    assert.ok(revertIdx > coIdx, `the normal revert must follow the sweep, got: ${cmds.join(' | ')}`);
  });

  it('sweep is NOT armed by unmerged rows alone (foreign conflict, no sequencer)', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        if (cmd === 'git rev-parse --git-path sequencer') return { stdout: join(dir, 'nope') + '\n', stderr: '' };
        if (cmd.includes('diff-tree')) return { stdout: 'pa/src/other.ts\n', stderr: '' };
        if (cmd === 'git status --porcelain') return { stdout: 'UU pa/src/foreign.ts\n', stderr: '' };
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
    });
    assert.ok(!cmds.some((c) => c.startsWith('git checkout -f')), `no sweep without a sequencer, got: ${cmds.join(' | ')}`);
  });

  it('T3: no sequencer + clean tree -> the sweep adds only the sequencer probe', async () => {
    await seedDraft(dir);
    const cmds: string[] = [];
    await executeRollbackFlag(gitRevertFlag(), {
      execFn: async (cmd: string) => {
        cmds.push(cmd);
        if (cmd === 'git rev-parse --git-path sequencer') return { stdout: join(dir, 'nope') + '\n', stderr: '' };
        return { stdout: cmd.includes('rev-parse') ? 'def5678\n' : '', stderr: '' };
      },
      gitGuardFn,
    });
    // The nightly path has no origin probe (2026-10-28) — the sweep adds only the
    // sequencer probe ahead of the guard/revert sequence.
    assert.equal(cmds[0], 'git rev-parse --git-path sequencer', `no extra git calls before the revert, got: ${cmds.join(' | ')}`);
    assert.ok(!cmds.some((c) => c === 'git remote get-url origin'), 'no origin probe on the nightly path');
  });
});
