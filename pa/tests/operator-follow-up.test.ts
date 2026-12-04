import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DeliveryResult, DeliverOpts } from '../src/lib/operator-output.js';
import { validateTaskPrompt } from '../src/lib/topic-tasks.js';
import { deliverFollowUp, followUpDedupKey, followUpSkillName, type FollowUpDeps } from '../src/lib/operator-follow-up.js';

function harness(result: Partial<DeliveryResult>, resumeOk = true) {
  const delivered: DeliverOpts[] = [];
  const resumed: unknown[][] = [];
  const deps: FollowUpDeps = {
    deliverFn: async (i) => {
      delivered.push(i);
      return { delivered: false, channel: 'pwa', requestedChannel: 'pwa', reason: 'sent', ...result } as DeliveryResult;
    },
    resumeFn: async (...a) => {
      resumed.push(a);
      return resumeOk;
    },
  };
  return { deps, delivered, resumed };
}

const base = { key: '0_5', title: 'Send now', prompt: 'Run the send.', createdBy: 'skill:example-skill', mode: 'run' as const };

describe('deliverFollowUp', () => {
  it('F1 run mode delivers a card then resumes the card conversation with the prompt', async () => {
    const h = harness({ delivered: true, reason: 'sent', taskId: 'vi-aaaaaaaaaaaa', key: '0_5' });
    const r = await deliverFollowUp(base, h.deps);
    assert.deepEqual(r, { status: 'started', conversationId: 'vi-aaaaaaaaaaaa', deliverKey: '0_5' });
    assert.deepEqual(h.delivered, [{
      subject: 'Send now',
      body: `Send now\n\nFollow-up ref: ${followUpDedupKey('0_5', 'Send now', 'Run the send.').split(':').pop()}`,
      destination: { conversation: '0_5' },
      opts: { skillName: 'example-skill', quiet: true, dedupKey: followUpDedupKey('0_5', 'Send now', 'Run the send.') },
    }]);
    assert.deepEqual(h.resumed, [['vi-aaaaaaaaaaaa', 'Run the send.', undefined, 'Send now']]);
  });

  it('F1b run mode bodies differ for the same title with different prompts (the card door duplicate guard is prompt-blind)', async () => {
    const a = harness({ delivered: true, taskId: 'vi-aaaaaaaaaaaa' });
    const b = harness({ delivered: true, taskId: 'vi-bbbbbbbbbbbb' });
    await deliverFollowUp(base, a.deps);
    await deliverFollowUp({ ...base, prompt: 'Run something else.' }, b.deps);
    assert.notEqual(a.delivered[0].body, b.delivered[0].body);
    assert.equal(a.delivered[0].subject, b.delivered[0].subject);
  });

  it('F2 origin task resumes directly with no card', async () => {
    const h = harness({ delivered: true });
    const r = await deliverFollowUp({ ...base, originTask: 'vi-0123456789ab' }, h.deps);
    assert.deepEqual(r, { status: 'started', conversationId: 'vi-0123456789ab' });
    assert.equal(h.delivered.length, 0);
    assert.deepEqual(h.resumed, [['vi-0123456789ab', 'Run the send.', undefined, 'Send now']]);
  });

  it('F3 card-dedup-suppressed is deduped and never resumes', async () => {
    const h = harness({ delivered: false, reason: 'card-dedup-suppressed' });
    const r = await deliverFollowUp(base, h.deps);
    assert.equal(r.status, 'deduped');
    assert.equal(h.resumed.length, 0);
  });

  it('F4 disabled is not-delivered and never resumes', async () => {
    const h = harness({ delivered: false, reason: 'disabled' });
    const r = await deliverFollowUp(base, h.deps);
    assert.equal(r.status, 'not-delivered');
    assert.equal(h.resumed.length, 0);
  });

  it('F5 a failed resume is turn-failed', async () => {
    const h = harness({ delivered: true, taskId: 'vi-bbbbbbbbbbbb' }, false);
    const r = await deliverFollowUp(base, h.deps);
    assert.deepEqual(r, { status: 'turn-failed', conversationId: 'vi-bbbbbbbbbbbb' });
  });

  it('F6 an invalid prompt is refused before any delivery', async () => {
    const h = harness({ delivered: true });
    const r = await deliverFollowUp({ ...base, prompt: 'a\nb' }, h.deps);
    const expected = validateTaskPrompt('a\nb');
    assert.equal(expected.ok, false);
    assert.deepEqual(r, { status: 'invalid', error: expected.ok ? '' : expected.error });
    assert.equal(h.delivered.length, 0);
  });

  it('F7 card mode puts the prompt in the body and never resumes', async () => {
    const h = harness({ delivered: true, reason: 'sent' });
    const r = await deliverFollowUp({ ...base, mode: 'card' }, h.deps);
    assert.equal(r.status, 'card');
    assert.equal(h.delivered[0].body, 'Run the send.');
    assert.equal(h.resumed.length, 0);
  });

  it('F8 skill name falls back to pa-follow-up for non-skill or malformed creators', () => {
    assert.equal(followUpSkillName('skill:example-skill'), 'example-skill');
    assert.equal(followUpSkillName('session:daily-recon'), 'pa-follow-up');
    assert.equal(followUpSkillName('skill:Bad Name'), 'pa-follow-up');
  });
});
