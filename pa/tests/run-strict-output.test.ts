import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile, readdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSkill, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { runCommand, hasStrictOutputVerdict, STRICT_OUTPUT_VERDICT_MARKERS, __runDeliveryTestOpts } from '../src/commands/run.js';
import { flushLog } from '../src/lib/log.js';
import type { CardInput, DeliveryCallOpts } from '../src/lib/operator-output.js';

// AI-323 (WP13; AI-329 is its folded duplicate): the commit-skill false-success
// class. `pa run`'s silent-no-op rule (isSilentNoOp) catches EMPTY output only —
// a worker that narrates "I have launched the build..." and exits 0 with no
// Step-4 verdict is recorded 'success', pa logs success, and nothing is
// delivered. The strict_output contract (default OFF, opt-in per skill
// frontmatter) closes it: a flagged skill's run is successful ONLY when the
// output carries a verdict marker; narration-only output downgrades to the
// honest failure (no success log line, honest operator-facing alert via the
// standard failure branch).

process.env.PA_NOTIFY_DISABLED = '1';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-run-strict-output-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  __runDeliveryTestOpts.opts = undefined;
});

afterEach(async () => {
  await flushLog();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

const OPERATOR_FRONTMATTER = ['operator_output: true'].join('\n');

interface CardCall {
  card: CardInput;
  opts: { repoRoot: string; paHomeDir?: string; refId?: string };
}

/** Card-transport spy — records card deliveries without touching the network
 *  or the real task_complete.py subprocess (self-contained per repo
 *  convention: copied, not imported across test files). */
function cardSpy(result: { ok: boolean; taskId?: string } = { ok: true, taskId: 'vi-strict1234567' }): {
  calls: CardCall[];
  fn: NonNullable<DeliveryCallOpts['cardFn']>;
} {
  const calls: CardCall[] = [];
  const fn = (async (card: CardInput, opts: CardCall['opts']) => {
    calls.push({ card, opts });
    return result;
  }) as NonNullable<DeliveryCallOpts['cardFn']>;
  return { calls, fn };
}

/** Clears the module-scope PA_NOTIFY_DISABLED='1' safety flag for the
 *  duration of one delivery-arm exercise — copied from
 *  tests/run-delivery-failure-inbox.test.ts. */
async function withDeliveryEnabled<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PA_NOTIFY_DISABLED;
  delete process.env.PA_NOTIFY_DISABLED;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PA_NOTIFY_DISABLED;
    else process.env.PA_NOTIFY_DISABLED = prev;
  }
}

async function configureReportingWorker(name: string, stdout: string): Promise<void> {
  const script = await writeScript(name, `process.stdout.write(${JSON.stringify(stdout)});`);
  await createTempConfig(tempDir, [
    { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
  ], {
    channels: {
      default_mint_channel: 'pwa',
      pwa: { enabled: true, default_conversation: '0_1' },
    },
  });
}

/** app.log.jsonl entries for the temp PA_HOME, parsed. */
async function readLogEntries(dir: string): Promise<any[]> {
  const raw = await readFile(join(dir, 'app.log.jsonl'), 'utf8').catch(() => '');
  return raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

describe('hasStrictOutputVerdict (pure marker check)', () => {
  it('marker set is exactly the spec-pinned Step-4 verdict vocabulary', () => {
    assert.deepEqual([...STRICT_OUTPUT_VERDICT_MARKERS], ['✅', 'ℹ️', '⚠️', 'COMMIT-DEFERRED']);
  });

  it('each marker satisfies; narration-only output does not', () => {
    assert.equal(hasStrictOutputVerdict('✅ commit: abc1234def ("subject") — local only'), true);
    assert.equal(hasStrictOutputVerdict('ℹ️ commit: nothing to commit — name paths explicitly.'), true);
    assert.equal(hasStrictOutputVerdict('⚠️ commit: something looks off'), true);
    assert.equal(hasStrictOutputVerdict('COMMIT-DEFERRED: foreign claim on src/x.ts'), true);
    assert.equal(hasStrictOutputVerdict('I have launched the build and will report shortly.'), false);
    assert.equal(hasStrictOutputVerdict('Step 1 done. Step 2 done. All steps finished.'), false);
  });

  it('empty and undefined output never satisfies', () => {
    assert.equal(hasStrictOutputVerdict(''), false);
    assert.equal(hasStrictOutputVerdict('   \n  '), false);
    assert.equal(hasStrictOutputVerdict(undefined), false);
  });

  it('a marker buried after narration still satisfies (workers prefix reasoning)', () => {
    assert.equal(hasStrictOutputVerdict('Let me check the working tree first...\n✅ commit: abc ("s")'), true);
  });
});

describe('runCommand — strict_output contract (AI-323, default OFF)', () => {
  it('CAN-FAIL TARGET: narration-only exit-0 with strict_output: true fails — no success log line, nothing delivered', async () => {
    await createTempSecrets(tempDir, 'TELEGRAM_BOT_TOKEN=test-token\n');
    await configureReportingWorker('narration.js', 'I have launched the build and will report shortly.');
    await createTempSkill(tempDir, 'narration-skill', [
      '---', OPERATOR_FRONTMATTER, 'strict_output: true', '---', 'prompt',
    ].join('\n'));

    const result = await runCommand('narration-skill');

    assert.equal(result.success, false,
      'a strict_output skill whose worker only narrated must NOT be recorded success');
    assert.equal(result.exitCode, 0, 'exit 0 IS the finding — kept as-is, like the silent-no-op rule');
    assert.ok((result.error ?? '').includes('no actionable output'),
      'the honest failure class must name the missing actionable output');

    await flushLog();
    const entries = await readLogEntries(tempDir);
    const violation = entries.find(
      (e) => e.level === 'error' && e.skill === 'narration-skill' && e.strictOutputViolation === true);
    assert.ok(violation, 'the violation must be logged as error with strictOutputViolation: true');

    // No success log line: every .meta writeLog recorded for this skill is 'error'.
    const logDir = join(tempDir, 'logs', 'narration-skill');
    const metaFiles = (await readdir(logDir)).filter((f) => f.endsWith('.meta'));
    assert.ok(metaFiles.length > 0, 'the run must have been recorded at all');
    for (const f of metaFiles) {
      const meta = JSON.parse(await readFile(join(logDir, f), 'utf8'));
      assert.equal(meta.status, 'error', 'writeLog must record status error — never success');
    }
  });

  it('narration-only output is NOT delivered as the success payload', async () => {
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('narration2.js', 'I have launched the build and will report shortly.');
    await createTempSkill(tempDir, 'narration-skill-2', [
      '---', OPERATOR_FRONTMATTER, 'strict_output: true', '---', 'prompt',
    ].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('narration-skill-2'));

    assert.equal(result.success, false);
    assert.equal(card.calls.length, 0,
      'narration-only output must never ride the success delivery path');
  });

  it('verdict-line output with strict_output: true succeeds and delivers', async () => {
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('verdict.js',
      'Checked the working tree.\n✅ commit: abc1234def ("test subject") — local only, not pushed.');
    await createTempSkill(tempDir, 'verdict-skill', [
      '---', OPERATOR_FRONTMATTER, 'strict_output: true', '---', 'prompt',
    ].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('verdict-skill'));

    assert.equal(result.success, true, 'a verdict marker satisfies the strict contract');
    assert.equal(card.calls.length, 1, 'the verdict output is delivered as the success payload');
  });

  it('flag absent — narration-only output behaves byte-identically to today (success + delivery)', async () => {
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('narration3.js', 'I have launched the build and will report shortly.');
    await createTempSkill(tempDir, 'plain-skill', [
      '---', OPERATOR_FRONTMATTER, '---', 'prompt',
    ].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('plain-skill'));

    assert.equal(result.success, true,
      'default OFF — a skill without strict_output keeps today\'s behavior');
    assert.equal(result.error, undefined);
    assert.equal(card.calls.length, 1);
  });

  it('COMMIT-DEFERRED output satisfies the strict check; the deferred downgrade owns the verdict (exitCode 2)', async () => {
    await createTempSecrets(tempDir, 'TELEGRAM_BOT_TOKEN=test-token\n');
    await configureReportingWorker('deferred.js', 'COMMIT-DEFERRED: foreign-claimed path src/x.ts');
    await createTempSkill(tempDir, 'deferred-skill', [
      '---', OPERATOR_FRONTMATTER, 'strict_output: true', '---', 'prompt',
    ].join('\n'));

    const result = await runCommand('deferred-skill');

    assert.equal(result.success, false, 'deferred is still a failure — via the existing downgrade');
    assert.equal(result.exitCode, 2, 'the COMMIT-DEFERRED downgrade\'s distinct exit code is preserved');
    assert.ok((result.error ?? '').includes('COMMIT-DEFERRED'));
    assert.ok(!(result.error ?? '').includes('no actionable output'),
      'the strict-violation class must NOT fire — a deferred verdict IS actionable output');
  });

  it('NO_OUTPUT sentinel is NOT a verdict under strict_output (the contract demands a marker)', async () => {
    await createTempSecrets(tempDir, 'TELEGRAM_BOT_TOKEN=test-token\n');
    await configureReportingWorker('sentinel.js', 'Ran the check.\nNO_OUTPUT');
    await createTempSkill(tempDir, 'sentinel-skill', [
      '---', OPERATOR_FRONTMATTER, 'strict_output: true', '---', 'prompt',
    ].join('\n'));

    const result = await runCommand('sentinel-skill');
    assert.equal(result.success, false,
      'a strict_output skill opted into "always emit a verdict" — the silence sentinel is not one');
    assert.ok((result.error ?? '').includes('no actionable output'));
  });
});
