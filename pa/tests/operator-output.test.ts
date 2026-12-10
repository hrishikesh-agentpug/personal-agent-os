import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import {
  deliverOperatorOutput,
  defaultPwaCardTransport,
  CONVERSATION_KEY_RE,
  type CardInput,
  type DeliveryCallOpts,
} from '../src/lib/operator-output.js';
import type { TopicRegistryEntry } from '../src/lib/topic-registry.js';
import type { ChannelsConfig } from '../src/types.js';
import type { DeliveryDlqEntry } from '../src/lib/delivery-dlq.js';
import { shapeFlatProseBody } from '../src/lib/flat-prose-shaper.js';
import { resolvePythonCommand } from '../src/lib/python.js';

let tempDir: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'PA_NOTIFY_DISABLED',
  'PA_ALERTS_CONVERSATION',
  'PA_ALERTS_CHAT_ID',
  'PA_ALERTS_THREAD_ID',
  'PA_SELF_IMPROVER_CHAT_ID',
  'PA_SELF_IMPROVER_THREAD_ID',
  'PA_TEST_NOTIFY_CHAT',
  'PA_TEST_NOTIFY_THREAD',
  // The card writer's filing budget (AI-420 residual): every test below runs
  // with this UNSET unless it sets it explicitly, so the 40 s handoff pin is
  // discriminating regardless of the operator shell's env.
  'PA_ROUTE_FILING_TIMEOUT_S',
  // G2 (2026-11-13): interpreter resolution must see a clean env — an
  // operator-set PA_PYTHON/PYTHON would legitimately change argv[0] and make
  // the seam pin non-discriminating.
  'PA_PYTHON',
  'PYTHON',
];

// The suite preload sets PA_NOTIFY_DISABLED=1; the demux honors it, so tests
// exercise transports with it cleared and restore per-case.
function clearEnv(): void {
  for (const k of ENV_KEYS) delete process.env[k];
}

beforeEach(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  clearEnv();
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

// --- spies / fakes -----------------------------------------------------------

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

function registryFn(entries: TopicRegistryEntry[]): NonNullable<DeliveryCallOpts['readRegistryFn']> {
  return () => entries;
}

const NO_SECRETS: NonNullable<DeliveryCallOpts['readSecretsFn']> = async () => ({});

/** console.error capture — log('warn'|'error') writes through console.error. */
function captureWarns(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  return {
    lines,
    restore: () => { console.error = orig; },
  };
}

// --- §1.2 destination resolution ---------------------------------------------

describe('deliverOperatorOutput — §1.2 destination resolution order', () => {
  it('tier 1: explicit conversation key wins over topic, env and channel defaults (WP-06: the card door carries it)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    process.env.PA_ALERTS_CONVERSATION = '0_9';
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: {
        conversation: '-100_4242',
        topic: { chat_id: '-200', thread_id: 5 },
      },
      opts: {
        cardFn: card.fn,
        loadConfigFn: configFn({ pwa: { enabled: true, default_conversation: '0_2' } }),
        readSecretsFn: NO_SECRETS, quietLog: true,
      },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.key, '-100_4242');
    assert.equal(card.calls.length, 1, 'the card door is the only transport');
    assert.equal(card.calls[0].card.homeTopic, '-100_4242');
  });

  it('tier 1: invalid conversation warns and falls through to the next tier', async () => {
    const warns = captureWarns();
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    try {
      const res = await deliverOperatorOutput({
        subject: 'S', body: 'B',
        destination: { conversation: 'garbage', topic: { chat_id: '-300', thread_id: 7 } },
        opts: { cardFn: card.fn, readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
      });
      assert.equal(res.key, '-300_7');
      assert.equal(card.calls[0].card.homeTopic, '-300_7');
      assert.ok(warns.lines.some((l) => l.includes('destination.conversation is not a valid key')), 'expected the invalid-conversation warn');
    } finally {
      warns.restore();
    }
  });

  it('tier 2: caller topic composes to a key (delivered on the card door)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topic: { chat_id: '-100', thread_id: 0 } },
      opts: { cardFn: card.fn, readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
    });
    assert.equal(res.key, '-100_0');
    assert.equal(card.calls[0].card.homeTopic, '-100_0');
  });

  it('tier 2: caller-specific topicKeys compose BEFORE the generic alerts chain', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topicKeys: { chatKey: 'PA_TEST_NOTIFY_CHAT', threadKey: 'PA_TEST_NOTIFY_THREAD' } },
      opts: {
        cardFn: card.fn, loadConfigFn: configFn(),
        readSecretsFn: async () => ({
          PA_TEST_NOTIFY_CHAT: '-555', PA_TEST_NOTIFY_THREAD: '44',
          PA_ALERTS_CHAT_ID: '-999', PA_ALERTS_THREAD_ID: '1',
        }),
        quietLog: true,
      },
    });
    assert.equal(res.key, '-555_44', 'caller keys beat the PA_ALERTS_* pair');
    assert.equal(card.calls[0].card.homeTopic, '-555_44');
  });

  it('tier 2: env value beats the same key in secrets (pick doctrine)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    process.env.PA_ALERTS_CHAT_ID = '-777';
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      opts: {
        cardFn: card.fn, loadConfigFn: configFn(),
        readSecretsFn: async () => ({ PA_ALERTS_CHAT_ID: '-999', PA_ALERTS_THREAD_ID: '12' }),
        quietLog: true,
      },
    });
    assert.equal(res.key, '-777_12');
    assert.equal(card.calls[0].card.homeTopic, '-777_12');
  });

  it('WP-06: the TELEGRAM_CHAT_ID fallback is DEAD — PA_ALERTS_CHAT_ID resolves alone', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      opts: {
        cardFn: card.fn, loadConfigFn: configFn(),
        readSecretsFn: async () => ({ PA_ALERTS_CHAT_ID: '-111', TELEGRAM_CHAT_ID: '-222,-333' }),
        quietLog: true,
      },
    });
    assert.equal(res.key, '-111_0');
  });

  it('WP-06: a secrets record carrying ONLY TELEGRAM_CHAT_ID resolves NOTHING — no-conversation', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      opts: {
        cardFn: card.fn, loadConfigFn: configFn(),
        readSecretsFn: async () => ({ TELEGRAM_CHAT_ID: '-222,-333' }),
        quietLog: true,
      },
    });
    assert.equal(res.reason, 'no-conversation');
    assert.equal(card.calls.length, 0);
  });

  it('tier 3: PA_ALERTS_CONVERSATION resolves between the topic chain and channel defaults', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      opts: {
        cardFn: card.fn, loadConfigFn: configFn({ pwa: { enabled: true, default_conversation: '0_2' } }),
        readSecretsFn: async () => ({ PA_ALERTS_CONVERSATION: '0_9' }),
        quietLog: true,
      },
    });
    assert.equal(res.key, '0_9');
    assert.equal(res.channel, 'pwa');
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.homeTopic, '0_9');
  });

  it('tier 3: env PA_ALERTS_CONVERSATION beats the same key in secrets', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    process.env.PA_ALERTS_CONVERSATION = '0_3';
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      opts: {
        cardFn: card.fn, loadConfigFn: configFn(),
        readSecretsFn: async () => ({ PA_ALERTS_CONVERSATION: '0_9' }),
        quietLog: true,
      },
    });
    assert.equal(res.key, '0_3');
    assert.equal(card.calls[0].card.homeTopic, '0_3');
  });

  it('WP-06: a config carrying BOTH channel defaults resolves the PWA default (the telegram tier is gone)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS,
        loadConfigFn: configFn({
          telegram: { enabled: true, default_conversation: '-100_5' },
          pwa: { enabled: true, default_conversation: '0_9' },
        }),
        quietLog: true,
      },
    });
    assert.equal(res.key, '0_9');
    assert.equal(res.channel, 'pwa');
    assert.equal(card.calls[0].card.homeTopic, '0_9');
  });

  it('tier 4/5: pwa channel default is reached when only pwa has one', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS,
        loadConfigFn: configFn({ pwa: { enabled: true, default_conversation: '0_8' } }),
        quietLog: true,
      },
    });
    assert.equal(res.key, '0_8');
    assert.equal(res.channel, 'pwa');
  });

  it('no-conversation: error-level log, delivered false, never throws, never DLQd', async () => {
    const warns = captureWarns();
    const dlq = dlqSpy();
    const card = cardSpy({ ok: true });
    try {
      const res = await deliverOperatorOutput({
        subject: 'S', body: 'B',
        opts: {
          cardFn: card.fn, appendDlqFn: dlq.fn,
          readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true,
        },
      });
      assert.equal(res.delivered, false);
      assert.equal(res.reason, 'no-conversation');
      assert.equal(res.dlqQueued, undefined);
      assert.equal(card.calls.length, 0);
      assert.equal(dlq.entries.length, 0, 'no-conversation is never DLQd');
      assert.ok(warns.lines.some((l) => l.includes('no destination resolved')));
    } finally {
      warns.restore();
    }
  });

  it('real PA_HOME secrets feed resolution when readSecretsFn is absent', async () => {
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100\nPA_ALERTS_THREAD_ID=5\n');
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      opts: { cardFn: card.fn, loadConfigFn: configFn(), quietLog: true },
    });
    assert.equal(res.key, '-100_5');
    assert.equal(card.calls[0].card.homeTopic, '-100_5');
  });
});

// --- §1.3 demotion -------------------------------------------------------------

describe('deliverOperatorOutput — §1.3 channel-off demotion (WP-06: pwa-only target)', () => {
  it('pwa literally-disabled with NO valid pwa default ⇒ fail-open card delivery on the resolved key', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const warns = captureWarns();
    try {
      const res = await deliverOperatorOutput({
        subject: 'S', body: 'B',
        destination: { conversation: '0_5' },
        opts: {
          cardFn: card.fn, readSecretsFn: NO_SECRETS,
          loadConfigFn: configFn({
            pwa: { enabled: false, default_conversation: '0_5' },
            telegram: { enabled: true, default_conversation: '-100_9' },
          }),
          quietLog: true,
        },
      });
      assert.equal(res.delivered, true);
      assert.equal(res.channel, 'pwa');
      assert.equal(res.requestedChannel, 'pwa');
      assert.equal(res.key, '0_5');
      assert.equal(res.demotedFrom, undefined, 'no target exists — never a demotion');
      assert.equal(card.calls.length, 1, 'the card door is the own transport — it runs');
      assert.ok(warns.lines.some((l) => l.includes('demotion checks failed')));
    } finally {
      warns.restore();
    }
  });

  it('telegram literally-disabled → demotes a frozen-era key to the pwa default (card transport, no token)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-bbbbbbbbbbbb' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '-100_7' },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS, // no token — the card arm needs none
        loadConfigFn: configFn({
          telegram: { enabled: false, default_conversation: '-100_7' },
          pwa: { enabled: true, default_conversation: '0_2' },
        }),
        quietLog: true,
      },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.channel, 'pwa');
    assert.equal(res.requestedChannel, 'telegram');
    assert.equal(res.demotedFrom, '-100_7');
    assert.equal(res.key, '0_2');
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.homeTopic, '0_2');
  });

  it('WP-06: demotion ignores a stale telegram default — the target is channels.pwa.default_conversation only', async () => {
    const card = cardSpy({ ok: true });
    const warns = captureWarns();
    try {
      const res = await deliverOperatorOutput({
        subject: 'S', body: 'B',
        destination: { conversation: '0_5' },
        opts: {
          cardFn: card.fn, readSecretsFn: NO_SECRETS,
          loadConfigFn: configFn({
            pwa: { enabled: false },
            telegram: { enabled: true, default_conversation: '-100_9' },
          }),
          // Registry pins telegram's default key back onto the pwa channel —
          // irrelevant post-WP-06: the demote TARGET is pwa's own default,
          // which this config lacks, so the check fails → fail-open.
          readRegistryFn: registryFn([
            { chatId: '-100', threadId: 9, key: '-100_9', name: 'alerts', channel: 'pwa', legacyString: false },
          ]),
          quietLog: true,
        },
      });
      assert.equal(res.channel, 'pwa', 'fail-open: resolved channel carries it anyway');
      assert.equal(res.key, '0_5');
      assert.equal(res.demotedFrom, undefined);
      assert.equal(card.calls.length, 1, 'delivers via the card door despite pwa disabled');
      assert.ok(warns.lines.some((l) => l.includes('demotion checks failed')));
    } finally {
      warns.restore();
    }
  });

  it('demotion fails when the pwa default is not a valid key — own transport + warn', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-cccccccccccc' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_5' },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS,
        loadConfigFn: configFn({
          pwa: { enabled: false, default_conversation: 'not-a-key' },
        }),
        quietLog: true,
      },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.channel, 'pwa');
    assert.equal(res.key, '0_5');
    assert.equal(res.demotedFrom, undefined);
    assert.equal(card.calls.length, 1);
  });

  it('demotion fails when the resolved channel and the pwa target are BOTH disabled — own transport + warn', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-dddddddddddd' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_5' },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS,
        loadConfigFn: configFn({
          pwa: { enabled: false, default_conversation: '0_9' },
          telegram: { enabled: false, default_conversation: '-100_9' },
        }),
        quietLog: true,
      },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.channel, 'pwa');
    assert.equal(res.key, '0_5');
    assert.equal(res.demotedFrom, undefined);
    assert.equal(card.calls.length, 1, 'both-disabled ⇒ own transport still delivers');
  });

  it('WP-06: a disabled telegram channel with a disabled pwa block ⇒ fail-open card on the frozen-era key', async () => {
    const card = cardSpy({ ok: true });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '-100_9' },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS,
        loadConfigFn: configFn({
          telegram: { enabled: false },
          pwa: { enabled: false, default_conversation: '0_3' },
        }),
        quietLog: true,
      },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.channel, 'telegram');
    assert.equal(res.key, '-100_9');
    assert.equal(res.demotedFrom, undefined);
    assert.equal(card.calls.length, 1, 'the card door carries the frozen-era key');
    assert.equal(card.calls[0].card.homeTopic, '-100_9');
  });

  it('body is NEVER mutated on demotion (the fallback_from doctrine)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-eeeeeeeeeeee' });
    const body = 'the exact delivery body\nwith two lines';
    const res = await deliverOperatorOutput({
      subject: 'S', body,
      destination: { conversation: '-100_7' },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS,
        loadConfigFn: configFn({
          telegram: { enabled: false, default_conversation: '-100_7' },
          pwa: { enabled: true, default_conversation: '0_2' },
        }),
        quietLog: true,
      },
    });
    assert.equal(res.demotedFrom, '-100_7');
    assert.equal(card.calls[0].card.body, body, 'demoted card carries the verbatim body');
  });
});

// --- ref/secret posture (WP-06: the telegram arm is gone) ----------------------

describe('deliverOperatorOutput — ref propagation and secret posture (WP-06)', () => {
  it('a minted refId rides the card opts; the body carries NO appended trailer', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-111111111111' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_1' },
      opts: { cardFn: card.fn, readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
    });
    assert.match(res.refId ?? '', /^s-[0-9a-f]{12}$/);
    assert.equal(card.calls[0].opts.refId, res.refId, 'the ref propagates to the transport');
    assert.equal(card.calls[0].card.body, 'B', 'the body is never mutated with a ref trailer');
  });

  it('a caller refId propagates verbatim; a body-stamped ref outranks it (one ref per message)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-222222222222' });
    const body = 'output text\n\n_Ref: s-aaaa1111bbbb_';
    const res = await deliverOperatorOutput({
      subject: 'S', body,
      destination: { conversation: '0_1' },
      opts: { cardFn: card.fn, refId: 's-1234abcd5678', readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
    });
    assert.equal(res.refId, 's-aaaa1111bbbb', 'the stamped ref flies');
    assert.equal(card.calls[0].card.body, body, 'the body keeps its own trailer verbatim');
  });

  it('WP-06: a pwa delivery needs NO token (D-run-failure-token posture is now the only posture)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-ffffffffffff' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_5' },
      opts: { cardFn: card.fn, readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.reason, 'sent');
  });

  it('PA_NOTIFY_DISABLED=1 short-circuits to reason disabled (no transport)', async () => {
    process.env.PA_NOTIFY_DISABLED = '1';
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_1' },
      opts: { cardFn: card.fn, readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
    });
    assert.equal(res.delivered, false);
    assert.equal(res.reason, 'disabled');
    assert.equal(card.calls.length, 0);
  });
});

// --- pwa transport -------------------------------------------------------------

describe('deliverOperatorOutput — pwa card transport', () => {
  it('cardFn spy: quiet defaults true, skillName passes through, short derives from subject', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-111111111111', cardRefId: 'r-abc123' });
    const res = await deliverOperatorOutput({
      subject: 'My subject line', body: 'the body',
      destination: { conversation: '0_5' },
      opts: { cardFn: card.fn, skillName: 'pa-notify', readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.reason, 'sent');
    assert.equal(res.channel, 'pwa');
    assert.equal(res.key, '0_5');
    assert.equal(res.cardRefId, 'r-abc123');
    assert.equal(card.calls.length, 1);
    const c = card.calls[0].card;
    assert.equal(c.quiet, true);
    assert.equal(c.skill, 'pa-notify');
    assert.equal(c.homeTopic, '0_5');
    assert.equal(c.title, 'My subject line');
    assert.equal(c.short, 'My subject line');
  });

  it('skillName defaults pa-delivery; an invalid skillName falls back to the default', async () => {
    const card = cardSpy({ ok: true });
    await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_5' },
      opts: { cardFn: card.fn, skillName: 'NOT_A_SKILL!', readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
    });
    assert.equal(card.calls[0].card.skill, 'pa-delivery');
  });

  it('duplicate-deliverable → delivered:true, reason duplicate-deliverable, never DLQd', async () => {
    const card = cardSpy({ ok: true, reason: 'duplicate-deliverable' });
    const dlq = dlqSpy();
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_5' },
      opts: { cardFn: card.fn, appendDlqFn: dlq.fn, readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.reason, 'duplicate-deliverable');
    assert.equal(dlq.entries.length, 0, 'duplicate-deliverable is benign — never DLQd');
    assert.equal(res.dlqQueued, undefined);
  });

  it('card-failed → send-failed + DLQd with reason card-failed', async () => {
    const card = cardSpy({ ok: false, reason: 'card-failed', detail: 'spawn exploded' });
    const dlq = dlqSpy();
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_5' },
      opts: {
        cardFn: card.fn, appendDlqFn: dlq.fn, skillName: 'reading-list-guide',
        readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true,
      },
    });
    assert.equal(res.delivered, false);
    assert.equal(res.reason, 'send-failed');
    assert.equal(res.dlqQueued, true);
    assert.equal(res.detail, 'spawn exploded');
    assert.equal(dlq.entries.length, 1);
    assert.equal(dlq.entries[0].reason, 'card-failed');
    assert.equal(dlq.entries[0].skill, 'reading-list-guide');
    assert.equal(dlq.entries[0].destination, '0_5');
  });

  it('a throwing cardFn still never throws — outer catch returns send-failed + queues', async () => {
    const dlq = dlqSpy();
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_5' },
      opts: {
        cardFn: async () => { throw new Error('transport exploded'); },
        appendDlqFn: dlq.fn, readSecretsFn: NO_SECRETS, loadConfigFn: configFn(), quietLog: true,
      },
    });
    assert.equal(res.delivered, false);
    assert.equal(res.reason, 'send-failed');
    assert.equal(res.dlqQueued, true);
    assert.match(res.detail ?? '', /transport exploded/);
  });
});

// --- defaultPwaCardTransport: the subprocess contract ----------------------------

/** Fake spawn: returns an EventEmitter-backed fake child; `responder` decides
 *  the close code and output per call. */
function fakeSpawn(responder: (argv: string[], callIndex: number) => { code?: number; stdout?: string; stderr?: string; error?: string; timeout?: boolean }) {
  const calls: Array<{ file: string; argv: string[]; opts: Record<string, unknown> }> = [];
  const fn = ((file: string, argv: string[], opts: Record<string, unknown>) => {
    calls.push({ file, argv, opts });
    const child = new EventEmitter() as ChildProcess & { killed: boolean };
    (child as unknown as { stdout: unknown }).stdout = new EventEmitter();
    (child as unknown as { stderr: unknown }).stderr = new EventEmitter();
    child.killed = false;
    const r = responder(argv, calls.length - 1);
    const stdout = (child as unknown as { stdout: EventEmitter }).stdout;
    const stderr = (child as unknown as { stderr: EventEmitter }).stderr;
    queueMicrotask(() => {
      if (r.error) {
        child.emit('error', new Error(r.error));
        return;
      }
      if (r.stdout) stdout.emit('data', Buffer.from(r.stdout));
      if (r.stderr) stderr.emit('data', Buffer.from(r.stderr));
      if (r.timeout) child.killed = true;
      child.emit('close', r.code ?? 0, null);
    });
    return child;
  }) as unknown as typeof import('child_process').spawn;
  return { calls, fn };
}

async function makeScratchRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'pa-w3repo-'));
  await mkdir(join(repo, 'projects', 'voice-inbox', 'scripts'), { recursive: true });
  return repo;
}

describe('defaultPwaCardTransport — §1.4/§1.5', () => {
  it('probe absent → subprocess: verbatim argv, --quiet, --long, --home-topic, windowsHide + filing-budget env; NO built-in spawn timeout (own tree-kill timer)', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '{"ok":true,"task_id":"vi-1234abcd5678","ref_id":"r-deadbeef"}\n' }));
    const card: CardInput = { skill: 'pa-delivery', title: 'T', body: 'short body', short: 'T', homeTopic: '0_5', quiet: true };
    const res = await defaultPwaCardTransport(card, { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn });
    assert.equal(res.ok, true);
    assert.equal(res.taskId, 'vi-1234abcd5678');
    assert.equal(res.cardRefId, 'r-deadbeef');
    assert.equal(spawn.calls.length, 1);
    const c = spawn.calls[0];
    assert.equal(c.argv[0], join(repo, 'projects', 'voice-inbox', 'scripts', 'task_complete.py'));
    assert.deepEqual(c.argv.slice(1), [
      '--create', '--skill', 'pa-delivery', '--title', 'T', '--short', 'T', '--quiet', '--home-topic', '0_5', '--long', 'short body',
    ]);
    assert.equal(c.opts.windowsHide, true);
    // The built-in `timeout` option kills only the direct child (the AI-420
    // orphan shape); the caller bound is the module's own tree-kill timer, so
    // the spawn opts must NOT carry a `timeout`.
    assert.equal(c.opts.timeout, undefined);
    assert.equal((c.opts.env as Record<string, string | undefined>).PA_ROUTE_FILING_TIMEOUT_S, '40');
  });

  it('G2: argv[0] is the shared resolvePythonCommand() result — never the bare literal that dies ENOENT on POSIX (PA_PYTHON pin still wins)', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '{"ok":true,"task_id":"vi-p1"}' }));
    await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    // resolvePythonCommand() resolves PYTHON → Programs scan → 'python' on
    // win32, python3-first on POSIX; the pin asserts the transport spawns
    // whatever THE RESOLVER picked, not a machine-specific literal (G2).
    assert.equal(spawn.calls[0].file, resolvePythonCommand());

    const pinned = fakeSpawn(() => ({ code: 0, stdout: '{"ok":true,"task_id":"vi-p2"}' }));
    process.env.PA_PYTHON = 'C:\\explicit\\pin\\python.exe';
    try {
      await defaultPwaCardTransport(
        { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true },
        { repoRoot: repo, paHomeDir: tempDir, pythonFn: pinned.fn },
      );
      assert.equal(pinned.calls[0].file, 'C:\\explicit\\pin\\python.exe', 'PA_PYTHON escape wins over the resolver');
    } finally {
      delete process.env.PA_PYTHON;
    }
  });

  it('carries --origin-task when the card names a conversation, and nothing when it does not', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '{"ok":true,"task_id":"vi-origin00001"}' }));
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true, originTask: 'vi-0123456789ab' },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, true);
    const argv = spawn.calls[0].argv;
    const i = argv.indexOf('--origin-task');
    assert.ok(i > 0, 'the flag is present');
    assert.equal(argv[i + 1], 'vi-0123456789ab', 'and never an empty value');

    const bare = fakeSpawn(() => ({ code: 0, stdout: '{"ok":true,"task_id":"vi-origin00002"}' }));
    await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: bare.fn },
    );
    assert.equal(bare.calls[0].argv.includes('--origin-task'), false, 'origin-less argv is unchanged');
  });

  it('failed:true → the writer\'s --failed form: skill/title/--failed/--reason (collapsed, ≤300)/--home-topic, never --quiet/--short/--long', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '{"ok":true,"task_id":"vi-0123456789ab","state":"failed"}' }));
    const long = 'Check: off-host\nNight: 2026-12-10\n' + 'x'.repeat(400);
    const res = await defaultPwaCardTransport(
      { skill: 'pa-notify', title: 'Release flow alarm: off-host not-started', body: long, short: 'S', quiet: false, failed: true, homeTopic: '0_0' },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, true);
    assert.equal(res.taskId, 'vi-0123456789ab');
    const argv = spawn.calls[0].argv.slice(1);
    const reason = long.replace(/\s+/g, ' ').trim().slice(0, 300);
    assert.deepEqual(argv, ['--create', '--skill', 'pa-notify', '--title', 'Release flow alarm: off-host not-started', '--failed', '--reason', reason, '--home-topic', '0_0']);
  });

  it('deliverOperatorOutput failed:true hands the transport a failed, non-quiet card', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-0123456789ab' });
    const res = await deliverOperatorOutput({
      subject: 'Release flow alarm: x', body: 'b',
      destination: { conversation: '0_0' },
      opts: { failed: true, cardFn: card.fn, loadConfigFn: configFn({ pwa: { enabled: true } }), readSecretsFn: NO_SECRETS, quietLog: true },
    });
    assert.equal(res.delivered, true);
    const sent: CardInput = card.calls[0].card;
    assert.equal(sent.failed, true);
    assert.equal(sent.quiet, false);
  });

  it('quiet:false omits --quiet', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '{"ok":true,"task_id":"vi-1"}' }));
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: false },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, true);
    assert.ok(!spawn.calls[0].argv.includes('--quiet'));
  });

  it('rc!=0 + duplicate-guard text on STDOUT → benign duplicate-deliverable (fail() prints stdout)', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ code: 1, stdout: '{"ok":false,"error":"duplicate skill deliverable within 24h: vi-abc; pass --force to record anyway"}' }));
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, true);
    assert.equal(res.reason, 'duplicate-deliverable');
  });

  it('duplicate-guard text on stderr (argparse form) also matches', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ code: 2, stderr: 'duplicate skill deliverable within 24h: vi-abc' }));
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.reason, 'duplicate-deliverable');
  });

  it('flat-prose refusal → ONE reshaped retry (flat-prose-shaper), then the final result stands', async () => {
    const repo = await makeScratchRepo();
    const originalBody = 'line one\nline two';
    const spawn = fakeSpawn((argv, i) => i === 0
      ? { code: 1, stdout: '{"ok":false,"error":"--summary is one unbroken block of prose (over 300 characters)"}' }
      : { code: 0, stdout: '{"ok":true,"task_id":"vi-retry1","ref_id":"r-2"}' });
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: originalBody, short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, true);
    assert.equal(res.taskId, 'vi-retry1');
    assert.equal(spawn.calls.length, 2, 'exactly one retry');
    const longIdx = spawn.calls[1].argv.indexOf('--long');
    // The retry body is the SHAPED body, never the old `> `-per-line wrap
    // (that wrap adds no blank line, so it could never pass the guard).
    assert.equal(spawn.calls[1].argv[longIdx + 1], shapeFlatProseBody(originalBody));
    assert.ok(!spawn.calls[1].argv[longIdx + 1].startsWith('> '), 'no longer the dead `> ` wrap');
  });

  it('a second failure after the retry → card-failed, no third attempt', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ code: 1, stdout: '{"ok":false,"error":"--summary is one unbroken block of prose"}' }));
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'wall', short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'card-failed');
    assert.equal(spawn.calls.length, 2);
  });

  it('body >3500 chars rides --long-file (tmp written + cleaned up)', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn((argv) => {
      const idx = argv.indexOf('--long-file');
      assert.ok(idx > 0, '--long-file present');
      return { code: 0, stdout: '{"ok":true,"task_id":"vi-big"}' };
    });
    const big = 'x'.repeat(4000);
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: big, short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, true);
    const idx = spawn.calls[0].argv.indexOf('--long-file');
    const tmpPath = spawn.calls[0].argv[idx + 1];
    assert.match(tmpPath, /delivery-long-.*\.txt$/);
    // tmp file is cleaned up after the spawn resolves
    await assert.rejects(readFile(tmpPath, 'utf8'));
    assert.ok(!spawn.calls[0].argv.includes('--long'));
  });

  it('spawn error event → card-failed with the error detail', async () => {
    const repo = await makeScratchRepo();
    const spawn = fakeSpawn(() => ({ error: 'spawn python ENOENT' }));
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'card-failed');
    assert.match(res.detail ?? '', /ENOENT/);
  });

  it('createWorkResultCard probe: a landed helper is adopted (frozen input, taskId+refId out)', async () => {
    const repo = await makeScratchRepo();
    await mkdir(join(repo, 'projects', 'voice-inbox', 'dist'), { recursive: true });
    await writeFile(
      join(repo, 'projects', 'voice-inbox', 'dist', 'work-result-card.js'),
      `module.exports = {
         createWorkResultCard: async (input) => {
           globalThis.__wrcCaptured = input;
           return { taskId: 'vi-helper', refId: 'r-helper' };
         },
       };`,
      'utf8',
    );
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '{}' }));
    const card: CardInput = { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', homeTopic: '0_5', quiet: true };
    const res = await defaultPwaCardTransport(card, { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn, refId: 's-feedbeef0001' });
    assert.equal(res.ok, true);
    assert.equal(res.taskId, 'vi-helper');
    assert.equal(res.cardRefId, 'r-helper');
    assert.equal(spawn.calls.length, 0, 'helper path never reaches the subprocess');
    assert.deepEqual((globalThis as Record<string, unknown>).__wrcCaptured, {
      kind: 'delivery', ref: 's-feedbeef0001', skill: 'pa-delivery', title: 'T',
      body: 'b', short: 'T', homeTopic: '0_5', quiet: true,
    });
    delete (globalThis as Record<string, unknown>).__wrcCaptured;
  });

  it('a landed helper that throws → card-failed (never crashes, never subprocess-fallbacks)', async () => {
    const repo = await makeScratchRepo();
    await mkdir(join(repo, 'projects', 'voice-inbox', 'dist'), { recursive: true });
    await writeFile(
      join(repo, 'projects', 'voice-inbox', 'dist', 'work-result-card.js'),
      'module.exports = { createWorkResultCard: async () => { throw new Error("helper blew up"); } };',
      'utf8',
    );
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '{}' }));
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'card-failed');
    assert.match(res.detail ?? '', /helper blew up/);
    assert.equal(spawn.calls.length, 0);
  });

  it('a landed module WITHOUT the export falls through to the subprocess', async () => {
    const repo = await makeScratchRepo();
    await mkdir(join(repo, 'projects', 'voice-inbox', 'dist'), { recursive: true });
    await writeFile(
      join(repo, 'projects', 'voice-inbox', 'dist', 'work-result-card.js'),
      'module.exports = { somethingElse: 1 };',
      'utf8',
    );
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '{"ok":true,"task_id":"vi-sub"}' }));
    const res = await defaultPwaCardTransport(
      { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true },
      { repoRoot: repo, paHomeDir: tempDir, pythonFn: spawn.fn },
    );
    assert.equal(res.ok, true);
    assert.equal(res.taskId, 'vi-sub');
    assert.equal(spawn.calls.length, 1);
  });
});

// --- seam robustness ----------------------------------------------------------

describe('deliverOperatorOutput — seam robustness', () => {
  it('a throwing loadConfigFn degrades to absent config (delivery still resolves)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-1' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_5' },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS,
        loadConfigFn: async () => { throw new Error('config exploded'); },
        quietLog: true,
      },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.channel, 'pwa');
  });

  it('CONVERSATION_KEY_RE accepts 0_<seq> pwa lanes and negative chat ids', () => {
    assert.ok(CONVERSATION_KEY_RE.test('0_5'));
    assert.ok(CONVERSATION_KEY_RE.test('-100_4242'));
    assert.ok(CONVERSATION_KEY_RE.test('123_0'));
    assert.ok(!CONVERSATION_KEY_RE.test('garbage'));
    assert.ok(!CONVERSATION_KEY_RE.test('-100'));
    assert.ok(!CONVERSATION_KEY_RE.test('0_5_2'));
  });
});

// --- card writer filing budget (AI-420 residual, mirrors 399d7f5) -------------

// The stub "python": a real node subprocess that prints, one JSON line, the
// PA_ROUTE_FILING_TIMEOUT_S it actually received plus the task_complete path
// it was handed, then exits 0. fakeSpawn cannot pin this — the whole point is
// what the CHILD's real environment carries, so the pythonFn seam wraps REAL
// spawn and taps the child's stdout in parallel with runCardSubprocess's own
// readers.
const ENV_STUB_SRC = [
  "const fs = require('fs');",
  "fs.writeSync(1, JSON.stringify({",
  "  budget: process.env.PA_ROUTE_FILING_TIMEOUT_S ?? null,",
  "  args: process.argv.slice(2),",
  "}) + '\\n');",
  '',
].join('\n');

function envCaptureSpawn(stubPath: string): {
  seen: Array<{ budget: string | null; args: string[] }>;
  fn: NonNullable<DeliveryCallOpts['pythonFn']>;
} {
  const seen: Array<{ budget: string | null; args: string[] }> = [];
  const fn = ((file: string, argv: string[], opts: Parameters<typeof realSpawn>[2]) => {
    const child = realSpawn(process.execPath, [stubPath, file, ...argv], opts);
    child.stdout?.on('data', (d: Buffer) => {
      try {
        seen.push(JSON.parse(d.toString().trim()) as { budget: string | null; args: string[] });
      } catch { /* partial line — ignore */ }
    });
    return child;
  }) as unknown as NonNullable<DeliveryCallOpts['pythonFn']>;
  return { seen, fn };
}

describe('defaultPwaCardTransport — card writer filing budget (AI-420 residual)', () => {
  async function makeEnvStub(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'pa-cardenv-'));
    const p = join(dir, 'env-stub.js');
    await writeFile(p, ENV_STUB_SRC, 'utf8');
    return p;
  }
  const card: CardInput = { skill: 'pa-delivery', title: 'T', body: 'b', short: 'T', quiet: true };

  it('the writer is handed PA_ROUTE_FILING_TIMEOUT_S=40 (real child env, operator value unset)', async () => {
    const stub = await makeEnvStub();
    const repo = await makeScratchRepo();
    const { seen, fn } = envCaptureSpawn(stub);
    const res = await defaultPwaCardTransport(card, { repoRoot: repo, paHomeDir: tempDir, pythonFn: fn });
    assert.equal(res.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].budget, '40');
    // args[0] is the python command; args[1] the script the writer was invoked with.
    assert.equal(seen[0].args[1], join(repo, 'projects', 'voice-inbox', 'scripts', 'task_complete.py'));
  });

  it('a smaller operator-set budget survives; a larger one is clamped to 40 (condition_resume.py semantics)', async () => {
    const stub = await makeEnvStub();
    const repo = await makeScratchRepo();
    process.env.PA_ROUTE_FILING_TIMEOUT_S = '5';
    try {
      const small = envCaptureSpawn(stub);
      await defaultPwaCardTransport(card, { repoRoot: repo, paHomeDir: tempDir, pythonFn: small.fn });
      assert.equal(small.seen[0]?.budget, '5');
    } finally {
      delete process.env.PA_ROUTE_FILING_TIMEOUT_S;
    }
    process.env.PA_ROUTE_FILING_TIMEOUT_S = '90';
    try {
      const large = envCaptureSpawn(stub);
      await defaultPwaCardTransport(card, { repoRoot: repo, paHomeDir: tempDir, pythonFn: large.fn });
      assert.equal(large.seen[0]?.budget, '40');
    } finally {
      delete process.env.PA_ROUTE_FILING_TIMEOUT_S;
    }
  });
});

// ---------------------------------------------------------------------------
// telegram-residue sweep (2026-11-17, item 2): dead-key successor remap.
// A topic key that classifies DEAD (non-zero chat, telegram channel or
// hidden — the WP-C classification) and has a live pwa successor (the SPEC §1
// successorForDeadTopic order) delivers to the successor; no successor ⇒
// today's behavior byte-identical.
// ---------------------------------------------------------------------------

describe('deliverOperatorOutput dead-key successor remap (telegram-residue sweep 2026-11-17)', () => {
  it('a dead topic key with a live successor delivers to the successor key', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-aaaaaaaaaaaa' });
    const warns = captureWarns();
    try {
      const res = await deliverOperatorOutput({
        subject: 'S', body: 'B',
        destination: { topic: { chat_id: '-100111', thread_id: 29 } },
        opts: {
          cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
          loadConfigFn: configFn(),
          readRegistryFn: registryFn([
            { chatId: '-100111', threadId: 29, key: '-100111_29', name: 'Work', hidden: true },
            { chatId: '0', threadId: 7, key: '0_7', name: 'Work', areaId: '-100111_29' },
          ] as TopicRegistryEntry[]),
        },
      });
      assert.equal(res.key, '0_7', 'dead key remapped to its live successor');
      assert.equal(res.requestedChannel, 'pwa', 'successor is a chat-0 pwa lane');
      assert.equal(res.delivered, true);
      assert.equal(card.calls.length, 1);
      assert.equal(card.calls[0].card.homeTopic, '0_7', 'the card lands on the successor');
      assert.ok(warns.lines.some((l) => l.includes('remapped')), 'the remap is logged');
    } finally {
      warns.restore();
    }
  });

  it('a dead topic key with NO successor keeps today\'s behavior (key unchanged)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-bbbbbbbbbbbb' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topic: { chat_id: '-100111', thread_id: 29 } },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(),
        readRegistryFn: registryFn([
          { chatId: '-100111', threadId: 29, key: '-100111_29', name: 'Work', hidden: true },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(res.key, '-100111_29', 'no successor ⇒ no invention');
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.homeTopic, '-100111_29');
  });

  it('a chat-0 key never remaps (chat-0 rows are never dead)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-cccccccccccc' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { conversation: '0_9' },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(),
        readRegistryFn: registryFn([
          { chatId: '0', threadId: 9, key: '0_9', name: 'Inbox', hidden: false },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(res.key, '0_9');
    assert.equal(card.calls.length, 1);
  });
});

// ---------------------------------------------------------------------------
// lane librarian wave (libn WP-L1, 2026-11-18): the arm-0 merged_into remap
// plus the ONE-TIME merge note on its deliveries (libn SPEC §2.1/§2.2).
// Legacy arms (area_id/lineage/name — the completed 2026-11-16 rehome) keep
// today's silent remap; only an arm-0 (merged-into) delivery appends the
// suffix once, and the marker is written ONLY after a confirmed card (sent
// OR duplicate-deliverable). The dedup hash, the DLQ body and the card body
// carry the SAME noted bytes — one local body everywhere.
// Red-first recipe (pa/tests/CLAUDE.md card-noise Fix B): the suffix text,
// store path and store shape are computed INLINE here — nothing is imported
// from the not-yet-built lane-merge-note module, so the pre-fix red run
// fails on behavior, not module-not-found.
// ---------------------------------------------------------------------------

const LIBN_NOTE_SUFFIX = (name: string): string =>
  '\n\nThis lane now also receives messages that were previously filed under "' + name + '".';
const LIBN_DEAD_KEY = '-100111_29';
const libnNoteStorePath = (): string => join(tempDir, 'voice-inbox', 'lane-merge-notes.json');

async function libnReadNoteStore(): Promise<{ version: number; noted: Record<string, string> } | undefined> {
  try {
    return JSON.parse(await readFile(libnNoteStorePath(), 'utf8')) as { version: number; noted: Record<string, string> };
  } catch {
    return undefined;
  }
}

describe('deliverOperatorOutput merged_into arm + one-time merge note (lane librarian libn 2026-11-18)', () => {
  it('dead topic key with a merged_into mapping delivers to the mapped lane', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-libn00000001' });
    const warns = captureWarns();
    try {
      const res = await deliverOperatorOutput({
        subject: 'S', body: 'B',
        destination: { topic: { chat_id: '-100111', thread_id: 29 } },
        opts: {
          cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
          loadConfigFn: configFn(), paHomeDir: tempDir,
          readRegistryFn: registryFn([
            { chatId: '-100111', threadId: 29, key: LIBN_DEAD_KEY, name: 'Travel', hidden: true, mergedInto: '0_71' },
            { chatId: '0', threadId: 71, key: '0_71', name: 'Travel & Local' },
          ] as TopicRegistryEntry[]),
        },
      });
      assert.equal(res.key, '0_71', 'arm-0 remap delivers to the merged_into target');
      assert.equal(res.delivered, true);
      assert.equal(card.calls.length, 1);
      assert.equal(card.calls[0].card.homeTopic, '0_71', 'the card lands on the merged_into lane');
      assert.ok(
        warns.lines.some((l) => l.includes('remapped') && l.includes('merged-into')),
        'the remap warn names the merged-into arm'
      );
    } finally {
      warns.restore();
    }
  });

  it('first delivery to a merged_into key appends the one-time note and marks the store', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-libn00000002' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topic: { chat_id: '-100111', thread_id: 29 } },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(), paHomeDir: tempDir,
        readRegistryFn: registryFn([
          { chatId: '-100111', threadId: 29, key: LIBN_DEAD_KEY, name: 'Travel', hidden: true, mergedInto: '0_71' },
          { chatId: '0', threadId: 71, key: '0_71', name: 'Travel & Local' },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(res.delivered, true);
    assert.equal(card.calls[0].card.body, 'B' + LIBN_NOTE_SUFFIX('Travel'), 'the card body carries the noted bytes');
    assert.equal(card.calls[0].card.title, 'S', 'title untouched');
    assert.equal(card.calls[0].card.short, 'S', 'short untouched');
    const store = await libnReadNoteStore();
    assert.ok(store, 'the store exists after a confirmed card');
    assert.equal(store?.version, 1, 'store shape version 1');
    const stamp = store?.noted[LIBN_DEAD_KEY];
    assert.ok(typeof stamp === 'string' && !isNaN(Date.parse(stamp)), 'an iso8601 timestamp marks the dead key');
  });

  it('second delivery to a noted merged_into key carries no note', async () => {
    await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
    await writeFile(
      libnNoteStorePath(),
      JSON.stringify({ version: 1, noted: { [LIBN_DEAD_KEY]: '2026-11-18T00:00:00.000Z' } }),
      'utf8'
    );
    const card = cardSpy({ ok: true, taskId: 'vi-libn00000003' });
    await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topic: { chat_id: '-100111', thread_id: 29 } },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(), paHomeDir: tempDir,
        readRegistryFn: registryFn([
          { chatId: '-100111', threadId: 29, key: LIBN_DEAD_KEY, name: 'Travel', hidden: true, mergedInto: '0_71' },
          { chatId: '0', threadId: 71, key: '0_71', name: 'Travel & Local' },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(card.calls.length, 1);
    assert.equal(card.calls[0].card.body, 'B', 'a noted key delivers the plain body');
  });

  it('a failed card to a merged_into key writes no note marker — and the DLQ body carries the noted bytes', async () => {
    const card = cardSpy({ ok: false, reason: 'card-failed', detail: 'boom' });
    const dlq = dlqSpy();
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topic: { chat_id: '-100111', thread_id: 29 } },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(), paHomeDir: tempDir, appendDlqFn: dlq.fn,
        readRegistryFn: registryFn([
          { chatId: '-100111', threadId: 29, key: LIBN_DEAD_KEY, name: 'Travel', hidden: true, mergedInto: '0_71' },
          { chatId: '0', threadId: 71, key: '0_71', name: 'Travel & Local' },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(res.delivered, false);
    assert.equal(await libnReadNoteStore(), undefined, 'no marker on a failed card — the next delivery re-attaches');
    assert.equal(dlq.entries.length, 1, 'the failure is DLQ-queued');
    assert.equal(dlq.entries[0]?.body, 'B' + LIBN_NOTE_SUFFIX('Travel'), 'the DLQ carries the SAME noted bytes');
  });

  it('a DLQ replay of a failed noted delivery does not double the note', async () => {
    // flushDeliveryDlq replays entry.body VERBATIM through the door
    // (delivery-dlq.ts replay seam: `body: e.body, destination: e.destination`).
    // A failed first attempt noted the body but wrote no marker, so the replay
    // must still carry EXACTLY ONE suffix — the note is one-time per delivery,
    // not per byte (deep-recheck 2026-11-18, pass 2).
    await mkdir(join(tempDir, 'voice-inbox'), { recursive: true });
    await writeFile(libnNoteStorePath(), JSON.stringify({ version: 1, noted: {} }), 'utf8');
    const fail = cardSpy({ ok: false, reason: 'card-failed', detail: 'boom' });
    const dlq = dlqSpy();
    const first = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topic: { chat_id: '-100111', thread_id: 29 } },
      opts: {
        cardFn: fail.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(), paHomeDir: tempDir, appendDlqFn: dlq.fn,
        readRegistryFn: registryFn([
          { chatId: '-100111', threadId: 29, key: LIBN_DEAD_KEY, name: 'Travel', hidden: true, mergedInto: '0_71' },
          { chatId: '0', threadId: 71, key: '0_71', name: 'Travel & Local' },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(first.delivered, false, 'the first attempt fails — nothing is marked');
    const replayBody = dlq.entries[0]?.body ?? '';
    assert.equal(replayBody, 'B' + LIBN_NOTE_SUFFIX('Travel'), 'the DLQ stores the noted bytes');
    const ok = cardSpy({ ok: true, taskId: 'vi-libn00000006' });
    const second = await deliverOperatorOutput({
      subject: 'S', body: replayBody, // the flush passes the STORED body verbatim
      destination: { topic: { chat_id: '-100111', thread_id: 29 } },
      opts: {
        cardFn: ok.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(), paHomeDir: tempDir,
        readRegistryFn: registryFn([
          { chatId: '-100111', threadId: 29, key: LIBN_DEAD_KEY, name: 'Travel', hidden: true, mergedInto: '0_71' },
          { chatId: '0', threadId: 71, key: '0_71', name: 'Travel & Local' },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(second.delivered, true);
    assert.equal(ok.calls[0].card.body, replayBody, 'the replayed noted body keeps exactly one suffix');
    const store = await libnReadNoteStore();
    assert.ok(store?.noted[LIBN_DEAD_KEY], 'the replay success marks the key');
  });

  it('an area_id-link successor delivery carries no note (silent)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-libn00000005' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topic: { chat_id: '-100111', thread_id: 29 } },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(), paHomeDir: tempDir,
        readRegistryFn: registryFn([
          { chatId: '-100111', threadId: 29, key: LIBN_DEAD_KEY, name: 'Travel', hidden: true },
          { chatId: '0', threadId: 7, key: '0_7', name: 'Travel & Local', areaId: LIBN_DEAD_KEY },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(res.key, '0_7', 'the legacy area_id arm still remaps');
    assert.equal(card.calls[0].card.body, 'B', 'a legacy-arm delivery carries no suffix');
    assert.equal(await libnReadNoteStore(), undefined, 'a legacy-arm delivery writes no store');
  });

  it('a duplicate-deliverable card still marks the store (sent AND duplicate-deliverable)', async () => {
    const card = cardSpy({ ok: true, reason: 'duplicate-deliverable', taskId: 'vi-libn00000006', cardRefId: 'r-libn00000006' });
    const res = await deliverOperatorOutput({
      subject: 'S', body: 'B',
      destination: { topic: { chat_id: '-100111', thread_id: 29 } },
      opts: {
        cardFn: card.fn, readSecretsFn: NO_SECRETS, quietLog: true,
        loadConfigFn: configFn(), paHomeDir: tempDir,
        readRegistryFn: registryFn([
          { chatId: '-100111', threadId: 29, key: LIBN_DEAD_KEY, name: 'Travel', hidden: true, mergedInto: '0_71' },
          { chatId: '0', threadId: 71, key: '0_71', name: 'Travel & Local' },
        ] as TopicRegistryEntry[]),
      },
    });
    assert.equal(res.reason, 'duplicate-deliverable');
    const store = await libnReadNoteStore();
    assert.ok(store?.noted[LIBN_DEAD_KEY], 'a confirmed duplicate-deliverable card marks the store too');
  });
});
