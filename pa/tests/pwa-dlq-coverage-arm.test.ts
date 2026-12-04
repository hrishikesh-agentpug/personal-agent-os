/**
 * Delivery-DLQ coverage arm tests (originally the telegram-optional-channel
 * wave, spec §1.7 + §6.2 + gate G4.3/G4.4).
 *
 * `runVoiceInboxFallback` flushes `flushDeliveryDlq` on every pass,
 * unconditionally (since 2026-11-17 — the bot's queue-drain `pwa-dlq` source
 * no longer exists). These cases pin that no channels-block shape (absent,
 * telegram enabled true/false) gates the arm, plus the replay path: a queued
 * entry must replay into `deliverOperatorOutput` carrying its STORED
 * destination key.
 *
 * Hermetic by construction: temp PA_HOME, an empty ledger path (the job's
 * scans read [] off a missing file), injected readConfigFn fixtures, and a
 * spy/wrapping flushDeliveryDlqFn — no network, no real config.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runVoiceInboxFallback, type VoiceInboxFallbackDeps } from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import { appendDeliveryDlq, deliveryDlqPath, flushDeliveryDlq } from '../src/lib/delivery-dlq.js';
import { deliverOperatorOutput } from '../src/lib/operator-output.js';
import { flushLog } from '../src/lib/log.js';

let paHomeDir: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ['PA_HOME', 'PA_NOTIFY_DISABLED'];

beforeEach(async () => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  paHomeDir = await mkdtemp(join(tmpdir(), 'pa-dlq-arm-'));
  process.env.PA_HOME = paHomeDir;
});

afterEach(async () => {
  await flushLog();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await rm(paHomeDir, { recursive: true, force: true });
});

/** The job's minimal deps for a coverage-arm test: a missing ledger reads []
 *  for every selector, so the only observable work is the arm itself. */
function emptyJobDeps(overrides: Partial<VoiceInboxFallbackDeps> = {}): VoiceInboxFallbackDeps {
  return {
    ledgerPathFn: () => join(paHomeDir, 'voice-inbox', 'ledger.sqlite'), // absent → all scans empty
    readConfigFn: () => ({ keywordTopics: {} }),
    ...overrides,
  };
}

describe('voice-inbox-fallback: delivery-DLQ coverage arm (literal-false gate)', () => {
  it('channels.telegram.enabled === false fires the flush — and it runs even on the no-candidates early return', async () => {
    let calls = 0;
    const result = await runVoiceInboxFallback(
      { now: Date.now(), everyMs: 300_000 },
      emptyJobDeps({
        readConfigFn: () => ({ keywordTopics: {}, channels: { telegram: { enabled: false } } }),
        flushDeliveryDlqFn: async () => {
          calls += 1;
          return { delivered: 0, retried: 0, quarantined: 0, dropped: 0, remaining: 0 };
        },
      }),
    );
    assert.equal(calls, 1, 'the arm must fire inside the early-return path too — a telegram-less install still has a DLQ');
    assert.equal(result.touched, 0);
    assert.equal((result.detail as Record<string, unknown>).pwaDlq, undefined, 'a zero-delivery flush records no detail');
  });

  it('absent channels block fires the flush', async () => {
    let calls = 0;
    const result = await runVoiceInboxFallback(
      { now: Date.now(), everyMs: 300_000 },
      emptyJobDeps({
        readConfigFn: () => ({ keywordTopics: {} }), // no channels field
        flushDeliveryDlqFn: async () => {
          calls += 1;
          return { delivered: 0, retried: 0, quarantined: 0, dropped: 0, remaining: 0 };
        },
      }),
    );
    assert.equal(calls, 1, 'the arm is unconditional — the bot that once owned the drain no longer exists');
    assert.equal(result.touched, 0);
  });

  it('channels.telegram.enabled === true fires the flush', async () => {
    let calls = 0;
    const result = await runVoiceInboxFallback(
      { now: Date.now(), everyMs: 300_000 },
      emptyJobDeps({
        readConfigFn: () => ({ keywordTopics: {}, channels: { telegram: { enabled: true }, pwa: { enabled: true } } }),
        flushDeliveryDlqFn: async () => {
          calls += 1;
          return { delivered: 0, retried: 0, quarantined: 0, dropped: 0, remaining: 0 };
        },
      }),
    );
    assert.equal(calls, 1);
  });

  it('a queued entry replays into deliverOperatorOutput with its STORED destination key', async () => {
    const storedKey = '0_42';
    await appendDeliveryDlq(
      {
        ts: new Date().toISOString(),
        destination: storedKey,
        subject: 'Card subject',
        body: 'Card body',
        ref_id: 's-abc123def456',
        reason: 'card-failed',
        skill: 'attention-card',
      },
      { paHomeDir },
    );

    const deliverCalls: Array<{ conversation?: string; skill?: string }> = [];
    const result = await runVoiceInboxFallback(
      { now: Date.now(), everyMs: 300_000 },
      emptyJobDeps({
        readConfigFn: () => ({ keywordTopics: {}, channels: { telegram: { enabled: false } } }),
        flushDeliveryDlqFn: async (opts) =>
          flushDeliveryDlq({
            ...opts,
            paHomeDir,
            deliverFn: async (input) => {
              deliverCalls.push({
                conversation: input.destination?.conversation,
                skill: input.opts?.skillName,
              });
              return {
                delivered: true,
                channel: 'pwa',
                requestedChannel: 'pwa',
                key: storedKey,
                reason: 'sent',
                refId: 's-abc123def456',
              };
            },
            notifyFn: async () => undefined,
          }),
      }),
    );

    assert.equal(deliverCalls.length, 1, 'the stored entry must be replayed once');
    assert.equal(deliverCalls[0].conversation, storedKey, 'replay carries the stored destination key verbatim');
    assert.equal(deliverCalls[0].skill, 'attention-card', 'replay ExampleBank — the stored skill survives');
    assert.equal(result.touched, 1, 'the delivered count joins touched');
    assert.equal((result.detail as Record<string, unknown>).pwaDlq, 1, 'detail.pwaDlq records the non-zero flush');
    assert.equal(existsSync(deliveryDlqPath(paHomeDir)), false, 'consumed entry leaves an unlinked (empty) queue file');
  });
});

describe('delivery-DLQ round-trip through the demux (gate G4.4)', () => {
  it('a card-transport failure queues via the demux; a working transport flushes and unlinks', async () => {
    delete process.env.PA_NOTIFY_DISABLED; // the preload master-mutes every transport
    const dlqPath = deliveryDlqPath(paHomeDir);
    const channelsFn = async () => ({ channels: { pwa: { enabled: true } } });

    // --- seed through the demux's own failure arm: cardFn fails → DLQ'd ---
    const seeded = await deliverOperatorOutput({
      subject: 'Seeded subject',
      body: 'Seeded body',
      destination: { conversation: '0_7' },
      opts: {
        paHomeDir,
        loadConfigFn: channelsFn,
        readSecretsFn: async () => ({}),
        readRegistryFn: () => [],
        cardFn: async () => ({ ok: false, reason: 'card-failed', detail: 'spawn rc=2' }),
      },
    });
    assert.equal(seeded.delivered, false);
    assert.equal(seeded.reason, 'send-failed', 'the demux reports the card failure class verbatim');
    assert.equal(seeded.dlqQueued, true, 'a plausibly-transient failure lands in the DLQ');

    // --- swap the transport to succeed; flush consumes the entry ---
    let cardCalls = 0;
    const flushed = await flushDeliveryDlq({
      paHomeDir,
      deliverFn: async (input) =>
        deliverOperatorOutput({
          subject: input.subject,
          body: input.body,
          destination: input.destination,
          opts: {
            paHomeDir,
            loadConfigFn: channelsFn,
            readSecretsFn: async () => ({}),
            readRegistryFn: () => [],
            cardFn: async (card) => {
              cardCalls += 1;
              assert.equal(card.homeTopic, '0_7', 'replay carries the stored destination key');
              return { ok: true, taskId: 'vi-replay1' };
            },
          },
        }),
      notifyFn: async () => undefined,
    });
    assert.equal(cardCalls, 1);
    assert.equal(flushed.delivered, 1);
    assert.equal(flushed.remaining, 0);
    assert.equal(existsSync(dlqPath), false, 'empty remaining ⇒ the queue file is unlinked');
  });
});
