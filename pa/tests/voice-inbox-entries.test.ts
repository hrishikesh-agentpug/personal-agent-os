import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_INBOX_ENTRY_PREFIX,
  VOICE_INBOX_TASK_RE,
  extractVoiceInboxTaskIds,
  taskIdsInText,
  STEER_PREFIX_INTERRUPT,
  STEER_PREFIX_QUEUE,
  STEER_PREFIX_FOLD,
  STEER_MESSAGE_MAX,
  VOICE_INBOX_STEER_DEADLINE_MS,
  STEER_REJECTED_PREFIX,
  steerPrefixFor,
  steerLeanText,
  steerQueuedText,
  isPastSteerDeadline,
  PWA_LANE_RESOURCE_RE,
} from '../src/lib/voice-inbox-entries.js';
import { VOICE_INBOX_ENTRY_PREFIX as PREFIX_FROM_DRAIN } from '../src/lib/route-queue-drain.js';

describe('VOICE_INBOX_TASK_RE + extractVoiceInboxTaskIds', () => {
  it('matches both inbox and routed shapes, dedupes in first-seen order', () => {
    const text =
      '[Voice inbox task vi-aaaaaaaaaaaa] alpha\n' +
      'then [Voice task vi-bbbbbbbbbbbb routed from inbox — reason: x] beta\n' +
      'and again [Voice inbox task vi-aaaaaaaaaaaa] dup';
    assert.deepEqual(extractVoiceInboxTaskIds(text), ['vi-aaaaaaaaaaaa', 'vi-bbbbbbbbbbbb']);
  });

  it('taskIdsInText is the twin (defensive lastIndex reset, same results)', () => {
    const text = '[Voice inbox task vi-0123456789ab] x';
    assert.deepEqual(taskIdsInText(text), ['vi-0123456789ab']);
  });

  it('requires the vi-<12 hex> shape and a closing bracket/space after the id', () => {
    assert.equal(extractVoiceInboxTaskIds('[Voice inbox task vi-xyz] t').length, 0);
    assert.equal(extractVoiceInboxTaskIds('[Voice inbox task vi-0123456789abzz] t').length, 0); // 14 hex
    assert.equal(extractVoiceInboxTaskIds('Voice inbox task vi-0123456789ab no bracket').length, 0);
    // Word char after the id does not match; `]` or whitespace DOES.
    assert.deepEqual(extractVoiceInboxTaskIds('[Voice inbox task vi-0123456789ab t'), ['vi-0123456789ab']);
  });
});

describe('steer prefixes and deadline', () => {
  it('steerPrefixFor maps interrupt vs queue; fold is its own literal', () => {
    assert.equal(steerPrefixFor('interrupt'), STEER_PREFIX_INTERRUPT);
    assert.equal(steerPrefixFor('queue'), STEER_PREFIX_QUEUE);
    assert.ok(STEER_PREFIX_INTERRUPT.includes('supersedes'));
    assert.ok(STEER_PREFIX_QUEUE.includes('Finish the step you are on'));
    assert.ok(STEER_PREFIX_FOLD.includes('Do both, in this order'));
  });

  it('isPastSteerDeadline: absent/unparseable ts counts as past; fresh ts holds', () => {
    assert.equal(isPastSteerDeadline(undefined), true);
    assert.equal(isPastSteerDeadline('not a date'), true);
    assert.equal(isPastSteerDeadline(new Date().toISOString()), false);
    const old = new Date(Date.now() - VOICE_INBOX_STEER_DEADLINE_MS - 1000).toISOString();
    assert.equal(isPastSteerDeadline(old), true);
    // The injected `now` seam works (fixture-time-pin, not wall-clock).
    const t0 = Date.parse('2026-09-26T00:00:00.000Z');
    assert.equal(isPastSteerDeadline('2026-09-26T00:00:00.000Z', t0 + VOICE_INBOX_STEER_DEADLINE_MS + 1), true);
    assert.equal(isPastSteerDeadline('2026-09-26T00:00:00.000Z', t0 + VOICE_INBOX_STEER_DEADLINE_MS), false);
  });

  it('pinned constants', () => {
    assert.equal(VOICE_INBOX_ENTRY_PREFIX, '[Voice inbox task ');
    assert.equal(PREFIX_FROM_DRAIN, VOICE_INBOX_ENTRY_PREFIX); // re-export identity
    assert.equal(STEER_MESSAGE_MAX, 4000);
    assert.equal(VOICE_INBOX_STEER_DEADLINE_MS, 600_000);
    assert.equal(STEER_REJECTED_PREFIX, '\n\n_(steer rejected:');
  });
});

describe('PWA_LANE_RESOURCE_RE', () => {
  it('matches the closed pwa-<chat>_<thread>-th<n> grammar', () => {
    assert.deepEqual(PWA_LANE_RESOURCE_RE.exec('pwa-0_5-th3')?.slice(1), ['0', '5', '3']);
    assert.deepEqual(PWA_LANE_RESOURCE_RE.exec('pwa--100_0-th12')?.slice(1), ['-100', '0', '12']);
  });

  it('rejects near-shapes: bookkeeping resource, telegram resources, prefixes', () => {
    assert.equal(PWA_LANE_RESOURCE_RE.test('pwa-0_5'), false);          // bookkeeping — never a dispatch resource
    assert.equal(PWA_LANE_RESOURCE_RE.test('pwa-0_5-th'), false);
    assert.equal(PWA_LANE_RESOURCE_RE.test('pwa-0_5-th3x'), false);
    assert.equal(PWA_LANE_RESOURCE_RE.test('topic-0_5-th3'), false);    // telegram thread
    assert.equal(PWA_LANE_RESOURCE_RE.test('topic--100_5'), false);     // telegram topic
    assert.equal(PWA_LANE_RESOURCE_RE.test('xpwa-0_5-th3'), false);     // not anchored
  });
});

describe('steerLeanText + steerQueuedText (lean steer admission, 2026-11-08)', () => {
  const cold = 'c'.repeat(3900); // template growth: cold text alone is ~3.9k
  it('the queued steer payload is prefix + lean_text when the line carries one', () => {
    const q = steerQueuedText('queue', { text: cold, lean_text: 'Add a header row too.' });
    assert.equal(q, STEER_PREFIX_QUEUE + 'Add a header row too.');
    assert.ok(q.length <= STEER_MESSAGE_MAX);
    assert.equal(steerQueuedText('interrupt', { text: cold, lean_text: 'x' }), STEER_PREFIX_INTERRUPT + 'x');
  });
  it('falls back to the cold text when lean_text is absent, blank, non-string or over the store band', () => {
    for (const lean of [undefined, '', '   ', 42, 'l'.repeat(STEER_MESSAGE_MAX + 1)]) {
      assert.equal(steerLeanText({ lean_text: lean }), undefined, String(lean));
      assert.equal(steerQueuedText('queue', { text: cold, lean_text: lean }), STEER_PREFIX_QUEUE + cold);
    }
    assert.equal(steerLeanText({ lean_text: 'l'.repeat(STEER_MESSAGE_MAX) })?.length, STEER_MESSAGE_MAX);
  });
  it('the PREFIXED lean must fit the admission cap too, else the cold text rides (2026-11-09 verifier)', () => {
    // lean alone is inside 1..4000 but prefix + lean is not: the thread lane
    // measures the framed message, so a lean the cap would refuse must not
    // displace a cold text that fits (queue-mode and interrupt-mode prefixes).
    const coldFits = 'c'.repeat(3700);
    for (const mode of ['queue', 'interrupt'] as const) {
      const prefix = steerPrefixFor(mode);
      const lean = 'l'.repeat(STEER_MESSAGE_MAX - prefix.length + 1); // framed = cap + 1
      assert.ok(steerLeanText({ lean_text: lean }) !== undefined, 'lean alone is inside the band');
      assert.equal(steerQueuedText(mode, { text: coldFits, lean_text: lean }), prefix + coldFits, mode);
      const exact = 'l'.repeat(STEER_MESSAGE_MAX - prefix.length); // framed = cap exactly
      assert.equal(steerQueuedText(mode, { text: coldFits, lean_text: exact }), prefix + exact, mode);
    }
  });
});
