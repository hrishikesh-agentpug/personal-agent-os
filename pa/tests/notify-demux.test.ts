import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { createHash } from 'crypto';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { notifyUser, TIMEOUT_DEDUP_MS } from '../src/lib/notify.js';
import { notifyCommand } from '../src/commands/notify-cmd.js';
import type { CardInput, DeliveryCallOpts } from '../src/lib/operator-output.js';
import type { ChannelsConfig } from '../src/types.js';
import type { DeliveryDlqEntry } from '../src/lib/delivery-dlq.js';

/**
 * W3 WP-2 seam tests — notifyUser/`pa notify` riding deliverOperatorOutput.
 * WP-06 (telegram-elimination): the demux has ONE transport (the pwa card
 * door); the former telegramSpy and its tier pins re-anchor to cardSpy
 * homeTopic pins, and the missing-token reason is gone.
 * These cases are seam-VISIBLE (injected transport spies), so they live here
 * and not in notify.test.ts, whose suite stays byte-stable as the dedup/
 * breaker regression pin.
 *
 * Environment note: the suite preload sets PA_NOTIFY_DISABLED=1; every test
 * that must reach a transport clears it in beforeEach and restores after.
 * The temp PA_HOME has no config.yaml unless createTempConfig ran — the demux
 * treats an absent config as absent channels (literal-false doctrine).
 */

let tempDir: string;

const ENV_KEYS = [
  'PA_NOTIFY_DISABLED',
  'PA_NOTIFY_TIMEOUT_MS',
  'PA_ALERTS_CHAT_ID',
  'PA_ALERTS_THREAD_ID',
  'PA_ALERTS_CONVERSATION',
];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
    else delete process.env[k];
  }
  await cleanup(tempDir);
});

// --- spies / captures --------------------------------------------------------

interface CardCall {
  card: CardInput;
  opts: { repoRoot: string; paHomeDir?: string; refId?: string };
}

function cardSpy(result: { ok: boolean; taskId?: string; cardRefId?: string; reason?: 'duplicate-deliverable' | 'card-failed'; detail?: string }) {
  const calls: CardCall[] = [];
  const fn = async (card: CardInput, opts: CardCall['opts']) => {
    calls.push({ card, opts });
    return result;
  };
  return { calls, fn };
}

function dlqSpy(): { entries: DeliveryDlqEntry[]; fn: NonNullable<DeliveryCallOpts['appendDlqFn']> } {
  const entries: DeliveryDlqEntry[] = [];
  const fn = async (e: DeliveryDlqEntry) => { entries.push(e); };
  return { entries, fn };
}

function configFn(channels?: ChannelsConfig): NonNullable<DeliveryCallOpts['loadConfigFn']> {
  return async () => (channels === undefined ? undefined : { channels });
}

/** console.error capture — log('warn'|'error') writes through console.error. */
function captureErrors(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  return { lines, restore: () => { console.error = orig; } };
}

/** console.log capture — notifyCommand prints its outcome; log('info') also
 *  writes here, so grep for the command's own line shapes. */
function captureStdout(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  return { lines, restore: () => { console.log = orig; } };
}

function dedupPath(key: string): string {
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 16);
  return join(tempDir, 'alert-state', `${hash}.json`);
}

async function dedupFileExists(key: string): Promise<boolean> {
  return readFile(dedupPath(key), 'utf8').then(() => true).catch(() => false);
}

async function readDedupFile(key: string): Promise<any> {
  return JSON.parse(await readFile(dedupPath(key), 'utf8'));
}

// --- conversation routing through notifyUser ---------------------------------

describe('notifyUser — demux destination routing', () => {
  it('opts.conversation 0_5 routes to the card transport with homeTopic verbatim', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa', cardRefId: 's-111111111111' });
    const result = await notifyUser('Subj', 'Bod', {
      conversation: '0_5',
      delivery: { cardFn: card.fn, loadConfigFn: configFn() },
    });
    assert.equal(result.sent, true);
    assert.equal(result.reason, 'sent');
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.homeTopic, '0_5', 'the conversation key reaches the card verbatim');
    assert.equal(card.calls[0].card.quiet, true, 'alerts are always quiet cards');
    assert.equal(card.calls[0].card.skill, 'pa-delivery', 'notifyUser default skillName');
    assert.equal(card.calls[0].card.title, 'Subj');
    assert.equal(card.calls[0].card.body, 'Subj\n\nBod', 'subject + body compose into the card body');
  });

  it('an injected cardFn taskId propagates to NotifyResult.taskId (the wrap proves G2.4)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-9999ffff0000' });
    const result = await notifyUser('Subj', 'Bod', {
      conversation: '0_5',
      delivery: { cardFn: card.fn, loadConfigFn: configFn() },
    });
    assert.equal(result.sent, true);
    assert.equal(result.taskId, 'vi-9999ffff0000', 'the card transport wrap captures taskId into the result');
  });

  it('WP-06: a frozen-era telegram-shaped key still delivers through the card door (homeTopic verbatim)', async () => {
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\nPA_ALERTS_THREAD_ID=42\n');
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const result = await notifyUser('Subj', 'Bod', {
      conversation: '-100_4242',
      delivery: { cardFn: card.fn, loadConfigFn: configFn() },
    });
    assert.equal(result.sent, true);
    assert.equal(result.taskId, 'vi-aaaaaaaaaaaa', 'the card transport is the only transport');
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.homeTopic, '-100_4242', 'the key reaches the card verbatim');
  });

  it('caller opts.topic beats PA_ALERTS_CONVERSATION; env-conversation fires only when no topic resolves', async () => {
    // Arm 1: alerts chat resolves → the topic tier wins over the env key.
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\nPA_ALERTS_THREAD_ID=42\n');
    process.env.PA_ALERTS_CONVERSATION = '0_9';
    const card1 = cardSpy({ ok: true, taskId: 'vi-a' });
    const r1 = await notifyUser('Subj', 'Bod', {
      delivery: { cardFn: card1.fn, loadConfigFn: configFn() },
    });
    assert.equal(r1.sent, true);
    assert.equal(card1.calls.length, 1, 'resolved alerts topic beats PA_ALERTS_CONVERSATION');
    assert.equal(card1.calls[0].card.homeTopic, '-100777_42');

    // Arm 2: no alerts chat anywhere → the env key is the destination, and it
    // beats a telegram channel default (tier 3 over tier 4).
    await createTempSecrets(tempDir, '');
    const card2 = cardSpy({ ok: true, taskId: 'vi-b' });
    const r2 = await notifyUser('Subj', 'Bod', {
      delivery: {
        cardFn: card2.fn,
        loadConfigFn: configFn({ telegram: { default_conversation: '-100_5' } }),
      },
    });
    assert.equal(r2.sent, true);
    assert.equal(card2.calls.length, 1, 'PA_ALERTS_CONVERSATION 0_9 must deliver a pwa card');
    assert.equal(card2.calls[0].card.homeTopic, '0_9');
  });

  it('no resolvable destination maps to no-chat-id with an error log and no dedup write', async () => {
    await createTempSecrets(tempDir, '');
    const errs = captureErrors();
    const card = cardSpy({ ok: true });
    try {
      const result = await notifyUser('Subj', 'Bod', {
        dedupKey: 'demux-no-conv',
        delivery: { cardFn: card.fn, loadConfigFn: configFn() },
      });
      assert.equal(result.sent, false);
      assert.equal(result.suppressed, false);
      assert.equal(result.reason, 'no-chat-id', "demux 'no-conversation' maps to notify's 'no-chat-id'");
    } finally {
      errs.restore();
    }
    assert.equal(card.calls.length, 0);
    assert.ok(
      errs.lines.some((l) => l.includes('no destination resolved') || l.includes('no-chat-id')),
      'an undeliverable alert must log loudly at error level',
    );
    assert.equal(await dedupFileExists('demux-no-conv'), false, 'never dedup an alert never attempted');
  });

  it('WP-06: the card door needs NO secret — a bare key delivers with zero token configuration', async () => {
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\nPA_ALERTS_THREAD_ID=42\n');
    const card = cardSpy({ ok: true, taskId: 'vi-tokless0001' });
    const result = await notifyUser('Subj', 'Bod', {
      dedupKey: 'demux-tokless',
      delivery: { cardFn: card.fn, loadConfigFn: configFn() },
    });
    assert.equal(result.sent, true);
    assert.equal(result.reason, 'sent');
    assert.equal(card.calls.length, 1);
    assert.equal(await dedupFileExists('demux-tokless'), true, 'a delivered card is a confirmed send');
  });

  it('WP-06: a literally-disabled telegram channel demotes a frozen-era key onto the pwa default with a warn', async () => {
    await createTempSecrets(tempDir, '');
    const errs = captureErrors();
    const card = cardSpy({ ok: true, taskId: 'vi-x' });
    try {
      const result = await notifyUser('Subj', 'Bod', {
        conversation: '-100_5',
        delivery: {
          cardFn: card.fn,
          loadConfigFn: configFn({
            telegram: { enabled: false },
            pwa: { enabled: true, default_conversation: '0_9' },
          }),
        },
      });
      assert.equal(result.sent, true, 'demotion delivers on the pwa card door');
    } finally {
      errs.restore();
    }
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.homeTopic, '0_9', 'demoted to channels.pwa.default_conversation verbatim');
    assert.ok(
      errs.lines.some((l) => l.includes('delivery demoted') && l.includes('pwa')),
      'a real demotion records itself on the warn line (demotedFrom lives on the DeliveryResult)',
    );
  });

  it('WP-06: pwa literally-disabled + no valid demote target ⇒ fail-open card delivery on the resolved key', async () => {
    await createTempSecrets(tempDir, '');
    const errs = captureErrors();
    const card = cardSpy({ ok: true, taskId: 'vi-y' });
    try {
      const result = await notifyUser('Subj', 'Bod', {
        conversation: '0_5',
        delivery: {
          cardFn: card.fn,
          loadConfigFn: configFn({ pwa: { enabled: false } }),
        },
      });
      assert.equal(result.sent, true, 'fail-open: delivery never silently dies');
    } finally {
      errs.restore();
    }
    assert.equal(card.calls.length, 1, 'the card door is the own transport — it runs');
    assert.equal(card.calls[0].card.homeTopic, '0_5', 'the resolved key is used, never an invented destination');
    assert.ok(
      errs.lines.some((l) => l.includes('demotion checks failed')),
      'the fail-open path warns loudly',
    );
  });

  it('PA_NOTIFY_DISABLED=1 short-circuits before any transport spy', async () => {
    process.env.PA_NOTIFY_DISABLED = '1';
    const card = cardSpy({ ok: true, taskId: 'vi-x' });
    const result = await notifyUser('Subj', 'Bod', {
      conversation: '0_5',
      dedupKey: 'demux-disabled',
      delivery: { cardFn: card.fn, loadConfigFn: configFn() },
    });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'disabled');
    assert.equal(card.calls.length, 0, 'the kill switch fires before the demux seam');
    assert.equal(await dedupFileExists('demux-disabled'), false);
  });

  it('dedup domain is channel-free: a delivered card suppresses a same-key telegram retry', async () => {
    await createTempSecrets(tempDir, '');
    const card = cardSpy({ ok: true, taskId: 'vi-first' });
    const first = await notifyUser('Subj', 'Bod', {
      dedupKey: 'channel-flap',
      conversation: '0_5',
      delivery: { cardFn: card.fn, loadConfigFn: configFn() },
    });
    assert.equal(first.sent, true);
    assert.equal(await dedupFileExists('channel-flap'), true, 'confirmed card send writes dedup state');

    const second = await notifyUser('Subj', 'Bod', {
      dedupKey: 'channel-flap',
      conversation: '-100_9',
      delivery: { cardFn: card.fn, loadConfigFn: configFn() },
    });
    assert.equal(second.suppressed, true);
    assert.equal(second.reason, 'dedup-suppressed');
    assert.equal(card.calls.length, 1, 'only the first delivery reached the transport');
  });

  it('card-failed maps to send-failed and queues the pre-demotion key into the DLQ', async () => {
    const card = cardSpy({ ok: false, reason: 'card-failed', detail: 'subprocess died' });
    const dlq = dlqSpy();
    const result = await notifyUser('Subj', 'Bod', {
      dedupKey: 'dlq-entry',
      conversation: '0_5',
      delivery: { cardFn: card.fn, appendDlqFn: dlq.fn, loadConfigFn: configFn() },
    });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'send-failed');
    assert.equal(dlq.entries.length, 1, 'transient card failures land in the delivery DLQ');
    assert.equal(dlq.entries[0].destination, '0_5', 'the DLQ stores the intent key, not a bypass');
    assert.equal(dlq.entries[0].reason, 'card-failed');
    assert.equal(dlq.entries[0].skill, 'pa-delivery');
    assert.equal(await dedupFileExists('dlq-entry'), false, 'a failed send never writes dedup state');
  });

  it('the timeout race still wraps the demux: hung card transport yields timeout-unknown-outcome + short mute', async () => {
    process.env.PA_NOTIFY_TIMEOUT_MS = '30';
    const card = { calls: 0, fn: async () => { await new Promise(() => {}); return { ok: true }; } };
    const result = await notifyUser('Subj', 'Bod', {
      dedupKey: 'demux-timeout',
      conversation: '0_5',
      delivery: { cardFn: card.fn as any, loadConfigFn: configFn() },
    });
    assert.equal(result.reason, 'timeout-unknown-outcome');
    const record = await readDedupFile('demux-timeout');
    assert.equal(record.windowMs, TIMEOUT_DEDUP_MS, 'timeout writes the short mute, not the escalated window');
    assert.equal(record.count ?? 0, 0);
  });
});

// --- `pa notify` CLI through the seam ----------------------------------------

describe('pa notify — grammar-extended --topic-thread', () => {
  it('--topic-thread 0_5 delivers a pwa card and prints "Alert sent (pwa card <taskId>)." (G2.4 spy-pin)', async () => {
    const out = captureStdout();
    const card = cardSpy({ ok: true, taskId: 'vi-deadbeef1234', cardRefId: 's-222222222222' });
    try {
      await notifyCommand(
        ['--subject', 'S', '--body', 'B', '--topic-thread', '0_5'],
        { delivery: { cardFn: card.fn, loadConfigFn: configFn() } },
      );
    } finally {
      out.restore();
    }
    assert.equal(card.calls.length, 1, 'the 0_5 key demuxes to the card transport');
    assert.equal(card.calls[0].card.homeTopic, '0_5');
    assert.equal(card.calls[0].card.skill, 'pa-notify', 'pa notify stamps its own skill name on the card');
    assert.equal(card.calls[0].card.quiet, true);
    assert.ok(
      out.lines.some((l) => l === 'Alert sent (pwa card vi-deadbeef1234).'),
      `stdout must carry the pwa card line; got: ${JSON.stringify(out.lines)}`,
    );
  });

  it('WP-06: --topic-thread -100_4242 delivers a card keyed to the explicit conversation', async () => {
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\nPA_ALERTS_THREAD_ID=42\n');
    const out = captureStdout();
    const card = cardSpy({ ok: true, taskId: 'vi-beefdead1234' });
    try {
      await notifyCommand(
        ['--subject', 'S', '--body', 'B', '--topic-thread', '-100_4242'],
        { delivery: { cardFn: card.fn, loadConfigFn: configFn() } },
      );
    } finally {
      out.restore();
    }
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.homeTopic, '-100_4242', 'the explicit key outranks the alerts topic');
    assert.ok(
      out.lines.some((l) => l === 'Alert sent (pwa card vi-beefdead1234).'),
      `the card line reports the transport; got: ${JSON.stringify(out.lines)}`,
    );
  });

  it('WP-06: --topic-thread 7822 bare integer composes the secrets-resolved chat into the card key', async () => {
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\nPA_ALERTS_THREAD_ID=42\n');
    const out = captureStdout();
    const card = cardSpy({ ok: true, taskId: 'vi-cafe1234abcd' });
    try {
      await notifyCommand(
        ['--subject', 'S', '--body', 'B', '--topic-thread', '7822'],
        { delivery: { cardFn: card.fn, loadConfigFn: configFn() } },
      );
    } finally {
      out.restore();
    }
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.homeTopic, '-100777_7822', 'chat from the secrets resolver; the bare integer overrides the thread only');
    assert.ok(out.lines.some((l) => l === 'Alert sent (pwa card vi-cafe1234abcd).'));
  });

  it('--topic-thread garbage is a parse error (exit 2), never a silent misroute', async () => {
    const errs = captureErrors();
    const origExit = process.exit;
    let exitCode: number | undefined;
    (process as unknown as { exit: (c: number) => never }).exit = (code: number) => {
      exitCode = code;
      throw new Error(`exit:${code}`);
    };
    try {
      await assert.rejects(
        () => notifyCommand(['--subject', 'S', '--body', 'B', '--topic-thread', 'garbage']),
        /exit:2/,
      );
      assert.equal(exitCode, 2);
    } finally {
      process.exit = origExit;
      errs.restore();
    }
    assert.ok(
      errs.lines.some((l) => l.includes('--topic-thread must be an integer thread id or a <chatId>_<threadId> key')),
      `the parse error names both accepted shapes; got: ${JSON.stringify(errs.lines)}`,
    );
  });

  it('--topic-thread with no value is the same parse error', async () => {
    const errs = captureErrors();
    const origExit = process.exit;
    (process as unknown as { exit: (c: number) => never }).exit = (code: number) => {
      throw new Error(`exit:${code}`);
    };
    try {
      await assert.rejects(
        () => notifyCommand(['--subject', 'S', '--body', 'B', '--topic-thread']),
        /exit:2/,
      );
    } finally {
      process.exit = origExit;
      errs.restore();
    }
  });
});
