import './test-env-guard.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir, homedir } from 'os';
import {
  buildRateLimitFixProposal,
  codeTargetForWorker,
  runRateLimitAutofixCli,
  silentNotify,
  type RateLimitFixRequest,
} from '../src/lib/rate-limit-autofix.js';

function request(): RateLimitFixRequest {
  return {
    signature: 'ef7bf244fc30',
    worker: 'zclaude',
    missReason: 'no-session-evidence',
    specimen: 'API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at',
    entries: Array.from({ length: 7 }, (_, i) => ({ timestamp: `2026-12-08T11:3${i}:00.000Z`, session_id: `s${i}` })),
    count: 7,
    evidenceFound: true,
    excerpt: 'EXCERPT-MARKER /' + 'Users/someone/x', // split so the pii-guard does not read the fixture as a real path
  };
}

describe('rate-limit autofix', () => {
  it('builds a subsystem proposal the code-fixer accepts, with no absolute path or excerpt in commit-visible text', () => {
    const { proposal, evidence } = buildRateLimitFixProposal(request());
    assert.equal(proposal.name, 'rate-limit-autofix-ef7bf244fc30');
    assert.equal(proposal.target_kind, 'subsystem');
    assert.equal(proposal.target_skill, 'rate-limit-classifier');
    assert.equal(proposal.code_target, 'pa/src/rate-limits-claude.ts');
    assert.equal(proposal.family, 'rate-limit-parser:ef7bf244fc30');
    assert.ok(proposal.reason.includes('pa/tests/rate-limits-claude.test.ts'));
    assert.ok(proposal.reason.includes('$PA_HOME/logs/rate-limit-retrospective/autofix-ef7bf244fc30.json'));
    assert.ok(proposal.reason.includes('If the evidence shows no real rate-limit refusal, change nothing.'), 'the brief must allow a no-change outcome');
    const texts = [proposal.reason, ...evidence.map((e) => e.error)];
    for (const t of texts) {
      assert.ok(!t.includes('EXCERPT-MARKER'));
      assert.ok(!t.includes('/Users/'));
      assert.ok(!t.includes(homedir()));
    }
    assert.equal(evidence.length, 5);
    const claudeFile = 'pa/src/rate-limits-claude.ts';
    assert.equal(codeTargetForWorker('claude'), claudeFile);
    assert.equal(codeTargetForWorker('zclaude'), claudeFile);
    assert.equal(codeTargetForWorker('agy'), 'pa/src/rate-limits-gemini.ts');
    assert.equal(codeTargetForWorker('codex'), 'pa/src/rate-limits-codex.ts');
    assert.equal(codeTargetForWorker('devin'), 'pa/src/rate-limits-devin.ts');
    assert.equal(codeTargetForWorker('opencode'), 'pa/src/rate-limits-opencode.ts');
    assert.equal(codeTargetForWorker('nope'), 'pa/src/rate-limits.ts');
  });

  it('a default install (PA_HOME unset) still hands the fixer worker the PA_HOME its brief names (verify 2026-12-09)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rl-autofix-home-'));
    const saved = { PA_HOME: process.env.PA_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    try {
      const path = join(dir, 'autofix-ef7bf244fc30.json');
      await writeFile(path, JSON.stringify(request()), 'utf8');
      delete process.env.PA_HOME;
      process.env.HOME = dir;
      process.env.USERPROFILE = dir;
      let seen: string | undefined = 'unset';
      await runRateLimitAutofixCli(path, {
        attemptCodeFixFn: async () => {
          seen = process.env.PA_HOME;
          return { outcome: 'code-fix-reverted', reason: 'stub' } as never;
        },
      });
      assert.equal(seen, join(dir, '.pa'));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('the CLI writes the code-fixer outcome beside the request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rl-autofix-'));
    try {
      const path = join(dir, 'autofix-ef7bf244fc30.json');
      await writeFile(path, JSON.stringify(request()), 'utf8');
      const seen: string[] = [];
      const notifyFns: unknown[] = [];
      await runRateLimitAutofixCli(path, {
        attemptCodeFixFn: async (proposal, _evidence, opts) => {
          seen.push(proposal.name);
          notifyFns.push(opts?.notifyFn);
          return { outcome: 'code-fix-reverted', reason: 'stub reason' } as never;
        },
      });
      const out = JSON.parse(await readFile(join(dir, 'autofix-ef7bf244fc30.outcome.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(out.outcome, 'code-fix-reverted');
      assert.equal(out.reason, 'stub reason');
      assert.equal(out.commitHash, null);
      assert.ok(!Number.isNaN(Date.parse(String(out.at))));
      assert.deepEqual(seen, ['rate-limit-autofix-ef7bf244fc30']);
      // The code-fixer's own starvation page must not become a second operator channel.
      assert.deepEqual(notifyFns, [silentNotify]);
      assert.deepEqual(await silentNotify('s', 'b'), { sent: false, suppressed: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
