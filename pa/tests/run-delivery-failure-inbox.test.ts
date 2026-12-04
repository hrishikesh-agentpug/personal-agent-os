import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSkill, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { runCommand, __runDeliveryTestOpts } from '../src/commands/run.js';
import { flushLog } from '../src/lib/log.js';
import type { CardInput, DeliveryCallOpts } from '../src/lib/operator-output.js';

// unified-routing-brain WP-0G, G4: `inbox_delivery: true` (SkillFrontmatter,
// pa/src/types.ts) declares that a skill's REAL answer already landed via
// `task_complete.py --create` — its `operator_output` declaration (WP-04) is a
// best-effort courtesy copy of the same text. Before this, EVERY delivery
// failure flipped `result.success = false` regardless, so
// `getLastSuccessfulRun` never advanced past a delivery-only hiccup and
// catchup's overdue scan re-fired the skill in full (re-gathering data,
// re-composing text, re-calling `task_complete.py --create`) — the retry
// source G1/G2's occurrence-key dedup exists to catch.

process.env.PA_NOTIFY_DISABLED = '1';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-run-delivery-inbox-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  __runDeliveryTestOpts.opts = undefined;
});

afterEach(async () => {
  __runDeliveryTestOpts.opts = undefined;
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

/** Failing card transport — the courtesy-copy failure path, no network. */
function failingCardSpy(detail = 'task_complete.py exited 2'): {
  calls: CardCall[];
  fn: NonNullable<DeliveryCallOpts['cardFn']>;
} {
  const calls: CardCall[] = [];
  const fn = (async (card: CardInput, opts: CardCall['opts']) => {
    calls.push({ card, opts });
    return { ok: false, reason: 'card-failed', detail };
  }) as NonNullable<DeliveryCallOpts['cardFn']>;
  return { calls, fn };
}

/** Clears the module-scope PA_NOTIFY_DISABLED='1' safety flag for the
 *  duration of one delivery-arm exercise — copied from tests/run.test.ts. */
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

async function configureReportingWorker(name: string): Promise<void> {
  const script = await writeScript(name, 'process.stdout.write("Daily briefing: all good");');
  await createTempConfig(tempDir, [
    { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
  ], {
    channels: {
      default_mint_channel: 'pwa',
      pwa: { enabled: true, default_conversation: '0_1' },
    },
  });
}

/** app.log.jsonl entries for a given skill, parsed. */
async function readLogEntries(dir: string): Promise<any[]> {
  const raw = await readFile(join(dir, 'app.log.jsonl'), 'utf8').catch(() => '');
  return raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

describe('runCommand — inbox_delivery courtesy-copy delivery failures', () => {
  it('inbox_delivery: true — a rejected card does NOT fail the run, still logs warn + appends error', async () => {
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('reject-inbox-true.js');
    await createTempSkill(tempDir, 'inbox-true-skill', [
      '---', OPERATOR_FRONTMATTER, 'inbox_delivery: true', '---', 'prompt',
    ].join('\n'));

    const card = failingCardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };
    const result = await withDeliveryEnabled(() => runCommand('inbox-true-skill'));

    assert.equal(card.calls.length, 1, 'the delivery should have been attempted exactly once');
    assert.equal(result.success, true,
      'inbox_delivery: true means operator_output is a courtesy copy — a failed card must not fail the run');
    assert.ok((result.error ?? '').includes('Operator delivery failed'),
      'the courtesy-copy failure must still be visible in result.error');

    await flushLog();
    const entries = await readLogEntries(tempDir);
    const warnEntry = entries.find(
      (e) => e.level === 'warn' && e.skill === 'inbox-true-skill' && e.deliveryFailed === true);
    assert.ok(warnEntry, 'a warn-level deliveryFailed log entry must still be written');
    const errorEntry = entries.find(
      (e) => e.level === 'error' && e.skill === 'inbox-true-skill' && e.deliveryFailed === true);
    assert.equal(errorEntry, undefined, 'inbox_delivery: true must downgrade the log level, not duplicate it at error');
  });

  it("REGRESSION GUARD: inbox_delivery absent — a rejected card still fails the run (today's behavior)", async () => {
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('reject-inbox-absent.js');
    await createTempSkill(tempDir, 'inbox-absent-skill', [
      '---', OPERATOR_FRONTMATTER, '---', 'prompt',
    ].join('\n'));

    const card = failingCardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };
    const result = await withDeliveryEnabled(() => runCommand('inbox-absent-skill'));

    assert.equal(result.success, false, 'without inbox_delivery, a rejected card must fail the run as before');
    assert.ok((result.error ?? '').includes('Operator delivery failed'));

    await flushLog();
    const entries = await readLogEntries(tempDir);
    const errorEntry = entries.find(
      (e) => e.level === 'error' && e.skill === 'inbox-absent-skill' && e.deliveryFailed === true);
    assert.ok(errorEntry, 'the regression path must still log at error level');
  });
});
