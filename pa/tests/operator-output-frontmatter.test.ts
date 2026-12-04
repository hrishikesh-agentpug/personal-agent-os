import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  createTempPaHome,
  createTempSkill,
  createTempConfig,
  createTempSecrets,
  cleanup,
} from './helpers.js';
import {
  runCommand,
  __runDeliveryTestOpts,
} from '../src/commands/run.js';
import type { CardInput, DeliveryCallOpts } from '../src/lib/operator-output.js';
import type { DeliveryDlqEntry } from '../src/lib/delivery-dlq.js';
import type { ChannelsConfig } from '../src/types.js';
import type { TopicRegistryEntry } from '../src/lib/topic-registry.js';

/**
 * WP-04 seam tests — `operator_output: true` frontmatter through loadSkill and
 * `pa run`'s delivery arm re-pointed at deliverOperatorOutput's pwa card leg
 * (the task_complete.py --create card door). The retired `telegram_output`
 * object contract parses NO delivery declaration and warns (no fallback).
 *
 * Environment note: the suite preload sets PA_NOTIFY_DISABLED=1; these tests
 * reach injected transport SPIES (not the network), but the demux checks the
 * flag before any transport, so it is cleared per-case via withDeliveryEnabled.
 * The temp PA_HOME has no config.yaml unless createTempConfig wrote one — the
 * destination is the config's default pwa conversation (WP-04 contract).
 */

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
  scriptDir = join(tmpdir(), `pa-test-oo-fm-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  __runDeliveryTestOpts.opts = undefined;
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

// --- spies / fixtures --------------------------------------------------------

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

/** A cmd worker whose whole stdout is `stdout`. Configured WITH the pwa
 *  channels block — the operator_output destination is the config's default
 *  pwa conversation (WP-04 contract). */
async function configureOutputWorker(name: string, stdout: string): Promise<void> {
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

interface SentCall {
  text: string;
  config: { chat_id: string; thread_id?: number; token_secret: string };
  token: string;
}


interface CardCall {
  card: CardInput;
  opts: { repoRoot: string; paHomeDir?: string; refId?: string };
}

function cardSpy(result: { ok: boolean; taskId?: string; cardRefId?: string; reason?: 'duplicate-deliverable' | 'card-failed'; detail?: string } = { ok: true, taskId: 'vi-test12345678' }): {
  calls: CardCall[];
  called: Promise<void>;
  fn: (card: CardInput, opts: CardCall['opts']) => Promise<typeof result>;
} {
  const calls: CardCall[] = [];
  let resolveCalled!: () => void;
  const called = new Promise<void>((resolve) => { resolveCalled = resolve; });
  const fn = async (card: CardInput, opts: CardCall['opts']) => {
    calls.push({ card, opts });
    resolveCalled();
    return result;
  };
  return { calls, called, fn };
}

function configFn(channels?: ChannelsConfig): NonNullable<DeliveryCallOpts['loadConfigFn']> {
  return async () => (channels === undefined ? undefined : { channels });
}

function pwaChannels(): ChannelsConfig {
  return { default_mint_channel: 'pwa', pwa: { enabled: true, default_conversation: '0_1' } } as ChannelsConfig;
}

/** The new declaration — a bare boolean, no destination fields. */
function operatorSkillFrontmatter(): string {
  return ['---', 'operator_output: true', '---', 'prompt'].join('\n');
}

/** Clears the suite preload's PA_NOTIFY_DISABLED=1 for one delivery-arm
 *  exercise (the demux's flag gate sits in front of every transport). */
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

describe('runCommand — operator_output delivery (WP-04)', () => {
  it("T1: operator_output: true delivers via the card transport, telegram untouched", async () => {
    await createTempSecrets(tempDir, '');
    await configureOutputWorker('out.js', 'Plot 26 fencing report: posts installed');
    await createTempSkill(tempDir, 'op-skill', operatorSkillFrontmatter());

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: configFn(pwaChannels()),
      readRegistryFn: () => [] as TopicRegistryEntry[],
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };

    const result = await withDeliveryEnabled(() => runCommand('op-skill'));

    assert.equal(result.success, true, 'a delivered card must keep the run successful');
    assert.equal(card.calls.length, 1, 'the card transport fires exactly once');
    assert.equal(card.calls[0].card.skill, 'op-skill', 'card --skill is the skill name');
    assert.equal(card.calls[0].card.homeTopic, '0_1', 'the destination is the config default pwa conversation');
    assert.equal(card.calls[0].card.quiet, true, 'skill deliveries are quiet cards');
    assert.equal(card.calls[0].card.body, 'Plot 26 fencing report: posts installed');
    assert.equal(card.calls[0].card.title.includes('op-skill'), true, 'the card title names the skill');
  });

  it("T2: a legacy telegram_output skill parses NO declaration — it delivers NOTHING (no fallback)", async () => {
    await createTempSecrets(tempDir, 'TELEGRAM_BOT_TOKEN=tok-xyz\n');
    await configureOutputWorker('out3.js', 'Legacy briefing');
    await createTempSkill(tempDir, 'legacy-tg-skill', [
      '---',
      'telegram_output:',
      '  chat_id: "-100"',
      '  thread_id: 42',
      '  token_secret: TELEGRAM_BOT_TOKEN',
      '---',
      'prompt',
    ].join('\n'));

    const card = cardSpy();
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map((a) => String(a)).join(' ')); };
    let result;
    try {
      __runDeliveryTestOpts.opts = {
        cardFn: card.fn,
        loadConfigFn: configFn(pwaChannels()),
        readRegistryFn: () => [] as TopicRegistryEntry[],
        readSecretsFn: async () => ({ TELEGRAM_BOT_TOKEN: 'tok-xyz' }),
        paHomeDir: tempDir,
      };
      result = await withDeliveryEnabled(() => runCommand('legacy-tg-skill'));
    } finally {
      console.warn = origWarn;
    }

    assert.equal(result.success, true, 'the skill ran; the retired key only forfeits delivery');
    assert.equal(card.calls.length, 0, 'a retired-key skill delivers NOTHING');
    assert.ok(warns.some((w) => w.includes('legacy-tg-skill') && w.includes('telegram_output') && w.includes('retired')),
      'the retired key warns at parse time');
  });

  it("T3: a card-only delivery needs no telegram secret — no missing-token failure exists", async () => {
    await createTempSecrets(tempDir, '');
    await configureOutputWorker('out4.js', 'Card-only deliverable');
    await createTempSkill(tempDir, 'op-notoken', operatorSkillFrontmatter());

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: configFn(pwaChannels()),
      readRegistryFn: () => [] as TopicRegistryEntry[],
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };

    const result = await withDeliveryEnabled(() => runCommand('op-notoken'));

    assert.equal(result.success, true, 'card delivery needs no telegram secret');
    assert.equal(result.error ?? '', '', 'no failure record may exist for a delivered card');
    assert.equal(card.calls.length, 1);
  });

  it('a card-transport failure is a recorded run failure and lands in the delivery DLQ', async () => {
    await createTempSecrets(tempDir, '');
    await configureOutputWorker('out5.js', 'Undeliverable card');
    await createTempSkill(tempDir, 'op-fail', operatorSkillFrontmatter());

    const card = cardSpy({ ok: false, reason: 'card-failed', detail: 'task_complete.py exited 2' });
    const dlq: DeliveryDlqEntry[] = [];
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      appendDlqFn: async (e: DeliveryDlqEntry) => { dlq.push(e); },
      loadConfigFn: configFn(pwaChannels()),
      readRegistryFn: () => [] as TopicRegistryEntry[],
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };

    const result = await withDeliveryEnabled(() => runCommand('op-fail'));

    assert.equal(result.success, false, 'a rejected card delivery must mark the run failed');
    assert.ok((result.error ?? '').includes('Operator delivery failed'),
      'the recorded verdict string stays pinned (run.test.ts byte-pin)');
    assert.ok((result.error ?? '').includes('send-failed'));
    assert.equal(dlq.length, 1, 'a plausibly-transient card failure lands in the delivery DLQ');
    assert.equal(dlq[0].destination, '0_1', 'the DLQ stores the intent key');
  });

  it('the NO_OUTPUT sentinel suppresses the card (deliver nothing by design)', async () => {
    await createTempSecrets(tempDir, '');
    await configureOutputWorker('out6.js', 'NO_OUTPUT');
    await createTempSkill(tempDir, 'op-sentinel', operatorSkillFrontmatter());

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: configFn(pwaChannels()),
      readRegistryFn: () => [] as TopicRegistryEntry[],
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };

    const result = await runCommand('op-sentinel');

    assert.equal(result.success, true, 'the sentinel is the designed escape hatch');
    assert.equal(card.calls.length, 0, 'the sentinel must suppress delivery');
  });

  it("G3.3: a failed run's operator-facing failure alert lands on the card transport", async () => {
    // A cmd: skill exiting 1 reaches handleSkillResult's failure branch via the
    // close path with alreadyAlertedPaSupport UNSET — the exhaustion path skips
    // the primary notifyUser leg entirely (worker-exec's own page covers it),
    // so an LLM-worker exhaustion fixture would wait on a card that correctly
    // never comes.
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: ['-e', 'process.exit(1)'], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ], {
      channels: {
        default_mint_channel: 'pwa',
        pwa: { enabled: true, default_conversation: '0_1' },
      },
    });
    await createTempSkill(tempDir, 'op-alert', [
      '---', 'operator_output: true', 'cmd: node -e "process.exit(1)"', 'timeout: 60', '---', 'prompt',
    ].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: configFn(pwaChannels()),
      readRegistryFn: () => [] as TopicRegistryEntry[],
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };

    const result = await runCommand('op-alert');
    // The failure notify is fire-and-forget — the deferred spy is the
    // deterministic wait point (its call is inside notifyUser's demux call).
    await Promise.race([
      card.called,
      new Promise((_, reject) => setTimeout(() => reject(new Error('card transport never invoked — the failure alert never reached the demux')), 10_000)),
    ]);

    assert.equal(result.success, false);
    assert.ok(card.calls.length >= 1, 'the failure alert must land on the card transport');
    const alertCard = card.calls[card.calls.length - 1];
    assert.ok(alertCard.card.title.includes('Skill failed: op-alert'),
      'the failure alert rides the primary family subject');
    assert.equal(alertCard.card.skill, 'pa-delivery',
      'the primary failure alert names no skill (the demux default) — the skillTopic mirror leg is gone');
  });
});

describe('runCommand — operator_output_receipts: never (card-noise Fix A, 2026-11-17)', () => {
  it('NEVER-1: a successful run delivers NO card; result.success and result.output are unchanged', async () => {
    await createTempSecrets(tempDir, '');
    await configureOutputWorker('quiet.js', 'commit abc1234 landed');
    await createTempSkill(tempDir, 'receipt-never', [
      '---', 'operator_output: true', 'operator_output_receipts: never', '---', 'prompt',
    ].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: configFn(pwaChannels()),
      readRegistryFn: () => [] as TopicRegistryEntry[],
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };

    const result = await withDeliveryEnabled(() => runCommand('receipt-never'));

    assert.equal(result.success, true, 'the run stays successful — suppression is not a failure');
    assert.equal(card.calls.length, 0, 'the success receipt must never mint a card');
    assert.equal(result.output, 'commit abc1234 landed', 'the run record keeps the full output (calling sessions read the sha/verdict)');
    assert.equal(result.error ?? '', '', 'no failure record may exist for a suppressed receipt');
  });

  it("NEVER-2: a failing run STILL pages the failure alert (suppression is success-path only)", async () => {
    await createTempSecrets(tempDir, '');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: ['-e', 'process.exit(1)'], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ], {
      channels: {
        default_mint_channel: 'pwa',
        pwa: { enabled: true, default_conversation: '0_1' },
      },
    });
    await createTempSkill(tempDir, 'receipt-never-fail', [
      '---', 'operator_output: true', 'operator_output_receipts: never', 'cmd: node -e "process.exit(1)"', 'timeout: 60', '---', 'prompt',
    ].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: configFn(pwaChannels()),
      readRegistryFn: () => [] as TopicRegistryEntry[],
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };

    const result = await runCommand('receipt-never-fail');
    await Promise.race([
      card.called,
      new Promise((_, reject) => setTimeout(() => reject(new Error('card transport never invoked — the failure alert must still page under receipts: never')), 10_000)),
    ]);

    assert.equal(result.success, false);
    assert.ok(card.calls.length >= 1, 'failure paging is unaffected by operator_output_receipts: never');
    assert.ok(card.calls[card.calls.length - 1].card.title.includes('Skill failed: receipt-never-fail'),
      'the failure alert rides the primary family subject');
  });
});
