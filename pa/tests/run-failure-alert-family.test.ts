/**
 * One skill failure = ONE alert family (backlog P3, verifier finding 4 of the
 * 2026-10-16 infra sweep) — WP-04 shape.
 *
 * handleSkillResult's failure branch used to page under TWO legs: the
 * pa-alerts primary keyed `skill-failed-<skill>` and the skill's own
 * telegram_output topic mirror keyed `skill-fail-topic-<skill>` (re-keyed onto
 * the primary's dedupKey by the 2026-10-16 fix, chained after the primary's
 * settle). The mirror existed because a skill's telegram_output named its OWN
 * destination topic; WP-04 retired the destination fields, so the mirror leg
 * is GONE — a failure now pages exactly once, through the primary alone, and
 * can never open a second family by construction.
 *
 * Both tests drive the REAL runCommand over a real failing skill and observe
 * the alerts through notifyUser's own forensic trail in app.log.jsonl plus the
 * __runDeliveryTestOpts transport seam — no network, no new exports. Re-adding
 * a mirror leg (or any second notify leg) makes these red. WP-06
 * (telegram-elimination): the transport is the pwa card door alone; the
 * former telegramSpy destination pins re-anchor to the card's homeTopic.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSkill, createTempSecrets, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { runCommand, __runDeliveryTestOpts } from '../src/commands/run.js';
import type { DeliveryCallOpts } from '../src/lib/operator-output.js';
import type { CardInput } from '../src/lib/operator-output.js';

let tempDir: string;
let scriptDir: string;

const ENV_KEYS = [
  'PA_NOTIFY_DISABLED',
  'PA_ALERTS_CHAT_ID',
  'PA_ALERTS_THREAD_ID',
  'PA_ALERTS_CONVERSATION',
  'TELEGRAM_CHAT_ID',
  'TELEGRAM_BOT_TOKEN',
];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-run-family-${Date.now()}`);
  // The primary page must resolve a REAL pa-alerts destination (chat from
  // secrets — env was cleared above) so its confirmed send writes the dedup
  // state and lands on the transport spy.
  await createTempSecrets(tempDir, [
    'TELEGRAM_BOT_TOKEN=123456:ABC-DEF-TEST-TOKEN',
    'PA_ALERTS_CHAT_ID=-1009990001',
    'PA_ALERTS_THREAD_ID=42',
  ].join('\n'));
});

afterEach(async () => {
  __runDeliveryTestOpts.opts = undefined;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
    else delete process.env[k];
  }
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

interface AppLogEntry {
  level?: string;
  module?: string;
  message?: string;
  subject?: string;
  dedupKey?: string;
  reason?: string;
  [key: string]: unknown;
}

async function readAppLog(): Promise<AppLogEntry[]> {
  await flushLog();
  const raw = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8').catch(() => '');
  const entries: AppLogEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line) as AppLogEntry); } catch { /* skip torn line */ }
  }
  return entries;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Transport spy (WP-06): every alert delivery lands on the pwa card door
 *  instead of the network. homeTopic carries the resolved destination key. */
function cardSpy(): { calls: { card: CardInput }[]; fn: NonNullable<DeliveryCallOpts['cardFn']> } {
  const calls: { card: CardInput }[] = [];
  const fn = (async (card: CardInput) => {
    calls.push({ card });
    return { ok: true, taskId: 'vi-cardspy000000', cardRefId: 's-cardspy000001' };
  }) as NonNullable<DeliveryCallOpts['cardFn']>;
  return { calls, fn };
}

/**
 * Wait until at least `expectedLegs` notify 'result' lines have settled for
 * `skill`'s "Skill failed:" subject, or the deadline passes. A leg that never
 * settles fails the assertions downstream (missing entries), so the deadline
 * is a safety net, not an expected path. `expectedLegs = 0` just waits out a
 * settle window (used by the no-mirror assertion to give a stray leg time to
 * show up and fail the test).
 */
async function settledNotifyEntries(skill: string, expectedLegs = 2): Promise<AppLogEntry[]> {
  const subject = `Skill failed: ${skill}`;
  const deadline = Date.now() + 15_000;
  let entries: AppLogEntry[] = [];
  while (Date.now() < deadline) {
    entries = await readAppLog();
    const results = entries.filter((e) => e.module === 'notify' && e.subject === subject && e.message === 'result');
    if (results.length >= expectedLegs) break;
    await sleep(250);
  }
  return entries.filter((e) => e.module === 'notify' && e.subject === subject);
}

describe('runCommand failure alerts — one failure, one dedup family (WP-04: no mirror leg)', () => {
  it('a failed operator_output skill pages exactly ONCE through the primary; no second leg exists', async () => {
    // A cmd: skill that exits 1 reaches handleSkillResult's failure branch via
    // the close path with alreadyAlertedPaSupport unset — the exact shape of
    // the reported "Skill failed: commit" double-page (both legs armed, in the
    // pre-WP-04 world).
    await createTempSkill(tempDir, 'dedup-probe', [
      '---',
      'cmd: node -e "process.exit(1)"',
      'timeout: 60',
      'operator_output: true',
      '---',
      'Dedup-family probe skill.',
    ].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: async () => undefined, // absent channels config = literal-false doctrine
    };

    const result = await runCommand('dedup-probe');
    assert.equal(result.success, false, 'the probe skill must actually fail');

    const notifyEntries = await settledNotifyEntries('dedup-probe', 1);
    assert.ok(
      notifyEntries.length >= 1,
      'the failure must alert at all (the primary leg, observed via the forensic trail)',
    );

    // THE family assertion: every leg of this failure carries ONE dedupKey.
    const keys = new Set(notifyEntries.map((e) => e.dedupKey));
    assert.deepEqual(
      [...keys],
      ['skill-failed-dedup-probe'],
      `one failure = one family; got: ${[...keys].join(', ')}`,
    );

    // Exactly ONE confirmed delivery, and it is the pa-alerts primary — there
    // is no mirror leg to suppress anymore.
    const results = notifyEntries.filter((e) => e.message === 'result');
    assert.equal(results.length, 1, 'exactly one notify leg settled (mirror leg is gone)');
    assert.equal(results.filter((e) => e.reason === 'sent').length, 1, 'exactly one page confirmed');
    assert.equal(card.calls.length, 1, 'the transport saw exactly one send');
    assert.ok(
      (card.calls[0].card.homeTopic ?? '').startsWith('-1009990001_'),
      'the surviving page is the pa-alerts primary (homeTopic composes the alerts key)',
    );
  });

  it('on failover exhaustion NO handleSkillResult notify leg fires (worker-exec already paged)', async () => {
    // runWithFailover exhaustion sets alreadyAlertedPaSupport=true, so the
    // pa-alerts primary is skipped. Pre-WP-04 the topic mirror was the only
    // remaining leg; with the mirror gone NOTHING fires from handleSkillResult
    // — worker-exec's own exhaustion page (`skill-exhausted-<skill>`, a
    // different family that does NOT ride the test seam) already covered it.
    const failScript = join(scriptDir, 'fail.js');
    const { writeFile, mkdir } = await import('fs/promises');
    await mkdir(scriptDir, { recursive: true });
    await writeFile(failScript, 'process.stderr.write("error"); process.exit(1);', 'utf8');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [failScript], check: 'echo ok', priority: 1, rate_limit_patterns: [], max_retries: 0 },
      { name: 'w2', command: 'node', args: [failScript], check: 'echo ok', priority: 2, rate_limit_patterns: [], max_retries: 0 },
    ]);
    await createTempSkill(tempDir, 'dedup-probe-exhaust', [
      '---',
      'operator_output: true',
      '---',
      'Dedup-family exhaustion probe skill.',
    ].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: async () => undefined,
    };

    // WITHOUT a resolvable pa-alerts destination: worker-exec's own exhaustion
    // page resolves 'no-conversation' — zero network — while the (now gone)
    // mirror leg must NOT attempt anything either.
    await createTempSecrets(tempDir, 'TELEGRAM_BOT_TOKEN=123456:ABC-DEF-TEST-TOKEN');

    const result = await runCommand('dedup-probe-exhaust');
    assert.equal(result.success, false);
    assert.equal(result.alreadyAlertedPaSupport, true, 'fixture sanity: exhaustion must have paged via worker-exec');

    // Settle window: give any stray mirror leg 15s to show up — it must not.
    const notifyEntries = await settledNotifyEntries('dedup-probe-exhaust', 0);
    assert.equal(notifyEntries.length, 0,
      'no handleSkillResult-originated notify leg may exist on the exhaustion path (mirror leg is gone)');
    assert.equal(card.calls.length, 0, 'zero deliveries for this failure outside worker-exec\'s own family');
  });
});
