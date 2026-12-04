import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import { readFile, stat } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  deliverOperatorOutput,
  type CardInput,
  type DeliveryCallOpts,
  type DeliveryResult,
} from '../src/lib/operator-output.js';

// Fix B of the 2026-11-17 operator card-noise wave: the pwa card mint inside
// deliverOperatorOutput consults the SAME alert-state dedup store the notify
// leg uses, under a caller-declared opts.dedupKey. The store FORMAT and
// escalation math are notify.ts's (sha1-16 key file, {timestamp, key,
// windowMs, count, bodyHash} record, doubling window capped at 24h); the
// primitives themselves are extracted to lib/alert-dedup.ts. These tests are
// written against the store path/hash formulas directly (not via imports of
// the new module) so the red-first run executes against the PRE-fix dist and
// fails on assertions, never on a missing module.

let tempDir: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['PA_NOTIFY_DISABLED', 'PA_HOME'];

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

// --- store-path helpers (notify.ts formulas, inlined for red-first) -----------

function hashOf(body: string): string {
  return createHash('sha1').update(body ?? '').digest('hex').slice(0, 16);
}

function dedupRecordPath(key: string): string {
  const h = createHash('sha1').update(key).digest('hex').slice(0, 16);
  return join(tempDir, 'alert-state', `${h}.json`);
}

async function readRecord(key: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(dedupRecordPath(key), 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function writeRecord(key: string, rec: Record<string, unknown>): Promise<void> {
  const { mkdir, writeFile } = await import('fs/promises');
  await mkdir(join(tempDir, 'alert-state'), { recursive: true });
  await writeFile(dedupRecordPath(key), JSON.stringify(rec), 'utf8');
}

// --- harness (mirrors operator-output.test.ts) --------------------------------

interface CardCall { card: CardInput; opts: { repoRoot: string; paHomeDir?: string; refId?: string } }

function cardSpy(result: { ok: boolean; taskId?: string; cardRefId?: string; reason?: 'duplicate-deliverable' | 'card-failed'; detail?: string }) {
  const calls: CardCall[] = [];
  const fn = async (card: CardInput, opts: CardCall['opts']) => {
    calls.push({ card, opts });
    return result;
  };
  return { calls, fn };
}

const NO_SECRETS: NonNullable<DeliveryCallOpts['readSecretsFn']> = async () => ({});

/** Fix B opts do not exist on the pre-fix DeliveryCallOpts type — the cast is
 *  what lets the red-first run COMPILE the test against the old types and
 *  fail on behavior, not on tsc. */
function dedupOpts(o: Record<string, unknown>): DeliveryCallOpts {
  return o as unknown as DeliveryCallOpts;
}

const BASE = { destination: { conversation: '0_5' }, readSecretsFn: NO_SECRETS, loadConfigFn: async () => undefined, quietLog: true } as const;

async function deliver(subject: string, body: string, extra: Record<string, unknown>): Promise<DeliveryResult> {
  return deliverOperatorOutput({ subject, body, ...BASE, opts: dedupOpts(extra) });
}

// --- the seam contract ---------------------------------------------------------

describe('deliverOperatorOutput — card-door dedup (Fix B, 2026-11-17 card-noise wave)', () => {
  it('same dedupKey + unchanged body within the window: ONE card mints, the repeat is suppressed', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-dedup0000001' });
    const first = await deliver('Skill failed: demo-skill', 'exit 1 (boom)', {
      cardFn: card.fn, dedupKey: 'skill-failed-demo-skill',
    });
    assert.equal(first.delivered, true);
    assert.equal(first.reason, 'sent');

    const second = await deliver('Skill failed: demo-skill', 'exit 1 (boom)', {
      cardFn: card.fn, dedupKey: 'skill-failed-demo-skill',
    });
    assert.equal((second as { reason?: string }).reason, 'card-dedup-suppressed', 'the repeat names the card-door suppression');
    assert.equal(second.delivered, false);
    assert.equal(card.calls.length, 1, 'ONE problem, ONE card — the repeat never reaches the transport');
  });

  it('the suppressed occurrence is COUNTED in the store and its window escalates (timestamp anchored to the delivery)', async () => {
    const t0 = 1_700_000_000_000;
    const card = cardSpy({ ok: true, taskId: 'vi-dedup0000002' });
    const now = (): number => t0;
    await deliver('reminders-liveness FAILURE: dlq-nonempty', 'DLQ non-empty: 3 entries', {
      cardFn: card.fn, dedupKey: 'reminders-liveness', nowFn: now,
    });
    await deliver('reminders-liveness FAILURE: dlq-nonempty', 'DLQ non-empty: 3 entries', {
      cardFn: card.fn, dedupKey: 'reminders-liveness', nowFn: (): number => t0 + 5 * 60_000,
    });
    const rec = await readRecord('reminders-liveness');
    assert.ok(rec, 'the store carries a record');
    assert.equal(rec!['count'], 2, 'the suppressed occurrence counted toward escalation');
    assert.equal(rec!['windowMs'], 2 * 3_600_000, 'the doubled window (base 1h, count 2) is stored');
    assert.equal(rec!['timestamp'], new Date(t0).toISOString(), 'the anchor stays the confirmed delivery, not the suppression');
    assert.equal(rec!['bodyHash'], hashOf('DLQ non-empty: 3 entries'));
  });

  it('a changed body after one base window DELIVERS and resets the ladder to the base window', async () => {
    const t0 = 1_700_000_000_000;
    const card = cardSpy({ ok: true, taskId: 'vi-dedup0000003' });
    const first = await deliver('reminders-liveness FAILURE: dlq-nonempty', 'DLQ non-empty: 3 entries', {
      cardFn: card.fn, dedupKey: 'reminders-liveness-changed', nowFn: (): number => t0,
    });
    assert.equal(first.delivered, true);
    const second = await deliver('reminders-liveness FAILURE: dlq-nonempty', 'DLQ non-empty: 7 entries now', {
      cardFn: card.fn, dedupKey: 'reminders-liveness-changed', nowFn: (): number => t0 + 3_600_001,
    });
    assert.equal(second.delivered, true, 'new information is not held behind the old ESCALATED window');
    assert.equal(second.reason, 'sent');
    assert.equal(card.calls.length, 2);
    const rec = await readRecord('reminders-liveness-changed');
    assert.equal(rec!['count'], 1, 'a changed body resets the count');
    assert.equal(rec!['windowMs'], 3_600_000, 'back to the base window');
    assert.equal(rec!['bodyHash'], hashOf('DLQ non-empty: 7 entries now'));
  });

  it('a changed body INSIDE the base window is still suppressed (notify parity — a timestamp-bearing body can never defeat dedup)', async () => {
    const t0 = 1_700_000_000_000;
    const card = cardSpy({ ok: true, taskId: 'vi-dedup0000003b' });
    await deliver('same problem', 'body v1', {
      cardFn: card.fn, dedupKey: 'changed-inside-window', nowFn: (): number => t0,
    });
    const second = await deliver('same problem', 'body v2 at 2026-11-17T03:00:00Z', {
      cardFn: card.fn, dedupKey: 'changed-inside-window', nowFn: (): number => t0 + 5 * 60_000,
    });
    assert.equal(second.delivered, false, 'the base window holds even a changed body');
    assert.equal((second as { reason?: string }).reason, 'card-dedup-suppressed');
    assert.equal(card.calls.length, 1);
    // And the changed occurrence still counts toward escalation, like every
    // suppressed occurrence at the door.
    const rec = await readRecord('changed-inside-window');
    assert.equal(rec!['count'], 2);
    assert.equal(rec!['windowMs'], 2 * 3_600_000);
  });

  it('no dedupKey — never suppressed, never touches the store (ad-hoc output, wave report cards, task cards)', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-dedup0000004' });
    const a = await deliver('Wave report', 'same body', { cardFn: card.fn });
    const b = await deliver('Wave report', 'same body', { cardFn: card.fn });
    assert.equal(a.delivered, true);
    assert.equal(b.delivered, true, 'the repeat delivers without a caller-declared key');
    assert.equal(card.calls.length, 2);
    await assert.rejects(stat(join(tempDir, 'alert-state')), 'no alert-state writes for key-less calls');
  });

  it('escalation-grade severity (error) with a dedupKey still delivers the repeat', async () => {
    const card = cardSpy({ ok: true, taskId: 'vi-dedup0000005' });
    await deliver('Fleet outage', 'nothing is answering', {
      cardFn: card.fn, dedupKey: 'fleet-outage', severity: 'error',
    });
    const second = await deliver('Fleet outage', 'nothing is answering', {
      cardFn: card.fn, dedupKey: 'fleet-outage', severity: 'error',
    });
    assert.equal(second.delivered, true, 'an error-grade page is never held by the door dedup');
    assert.equal(second.reason, 'sent');
    assert.equal(card.calls.length, 2);
  });

  it('after the window expires the repeat delivers and the ladder advances from the stored count', async () => {
    const t0 = 1_700_000_000_000;
    const card = cardSpy({ ok: true, taskId: 'vi-dedup0000006' });
    await deliver('same problem', 'same body', {
      cardFn: card.fn, dedupKey: 'ladder', nowFn: (): number => t0,
    });
    const later = await deliver('same problem', 'same body', {
      cardFn: card.fn, dedupKey: 'ladder', nowFn: (): number => t0 + 3_600_001,
    });
    assert.equal(later.delivered, true, 'outside the stored window it pages again');
    const rec = await readRecord('ladder');
    assert.equal(rec!['count'], 2);
    assert.equal(rec!['windowMs'], 2 * 3_600_000, 'the next window is doubled');
  });

  it('a record written by the notify leg (same store, same format) suppresses the card repeat — one shared store', async () => {
    const t0 = 1_700_000_000_000;
    // The exact confirmed-send record shape notify.ts writes on a delivered
    // alert (timestamp, key, windowMs, count, bodyHash).
    await writeRecord('cross-leg', {
      timestamp: new Date(t0).toISOString(),
      key: 'cross-leg',
      windowMs: 3_600_000,
      count: 1,
      bodyHash: hashOf('shared body'),
    });
    const card = cardSpy({ ok: true, taskId: 'vi-dedup0000007' });
    const res = await deliver('same problem', 'shared body', {
      cardFn: card.fn, dedupKey: 'cross-leg', nowFn: (): number => t0 + 60_000,
    });
    assert.equal(res.delivered, false);
    assert.equal((res as { reason?: string }).reason, 'card-dedup-suppressed');
    assert.equal(card.calls.length, 0);
  });

  it('dedup state is written ONLY on a confirmed send — a failed card never arms suppression', async () => {
    const failing = cardSpy({ ok: false, reason: 'card-failed', detail: 'writer exploded' });
    await deliver('same problem', 'same body', { cardFn: failing.fn, dedupKey: 'failed-send' });
    const rec = await readRecord('failed-send');
    assert.equal(rec, undefined, 'no record after a failed mint');

    // And a later identical call therefore DELIVERS (nothing was armed).
    const retry = cardSpy({ ok: true, taskId: 'vi-dedup0000008' });
    const res = await deliver('same problem', 'same body', { cardFn: retry.fn, dedupKey: 'failed-send' });
    assert.equal(res.delivered, true);
    assert.equal(retry.calls.length, 1);
  });
});
