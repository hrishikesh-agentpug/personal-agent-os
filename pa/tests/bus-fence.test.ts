// P6 (SPEC §3.8, §5 P6; PLAN §4.7 + §10 scenario 6): the receiver-side privacy
// fence on the queue envelope. This is the security boundary between the
// Personal and Work machines, so every refusal code has its own case, the
// refusal ORDER is proven with envelopes that break two checks, and the allow
// path returns the local address and kind the ingest gate delivers to.
// R2: the module is reached through an any-typed namespace.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { FAKE_SLACK_BOT_SHORT } from './support/fake-secrets.js';

let tempDir: string;
beforeEach(async () => {
  tempDir = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(tempDir);
});

async function fence(): Promise<any> {
  return await import('../src/lib/bus-fence.js');
}

interface Calls { local: string; kind: string }
function ctx(over?: Record<string, unknown>, calls?: Calls[], exists = true): any {
  return {
    peer: 'win',
    peerProfile: 'personal',
    selfMachine: 'mac',
    addresseeExists: async (local: string, kind: string) => {
      calls?.push({ local, kind });
      return exists;
    },
    ...over,
  };
}

/** A fully valid wire envelope from the personal machine `win`. */
function wire(over?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'bus-0123456789ab',
    from: 'win/claude@pa-framework#123',
    to: 'mac/conv:vi-0123456789ab',
    ts: '2026-11-30T08:00:00.000Z',
    hops: 0,
    reply_to: null,
    body: 'please check the build',
    hash: 'abcdef0123456789',
    sender_profile: 'personal',
    class: 'coordination',
    kind: 'message',
    ...over,
  };
}

async function verdict(env: unknown, c = ctx()): Promise<any> {
  const m = await fence();
  return await m.checkBusFence(env, c);
}

async function refuses(env: unknown, code: string, c = ctx()): Promise<void> {
  const v = await verdict(env, c);
  assert.equal(v.allowed, false, `expected refusal ${code}, got ${JSON.stringify(v)}`);
  assert.equal(v.code, code);
  assert.equal(typeof v.reason, 'string');
  assert.ok(v.reason.length > 0);
}

describe('P6 fence: constants', () => {
  it('caps are the §3.1 values', async () => {
    const m = await fence();
    assert.equal(m.BUS_XM_MAX_BODY_CHARS, 8192);
    assert.equal(m.BUS_XM_MAX_BYTES, 65536);
  });
});

describe('P6 fence: allow path', () => {
  it('a valid envelope to a session returns local and kind', async () => {
    const calls: Calls[] = [];
    const v = await verdict(wire({ to: 'mac/claude@pa-framework#77' }), ctx({}, calls));
    assert.deepEqual(v, { allowed: true, local: 'claude@pa-framework#77', kind: 'session' });
    assert.deepEqual(calls, [{ local: 'claude@pa-framework#77', kind: 'session' }]);
  });

  it('conversation, lane and mailbox addressees classify', async () => {
    assert.deepEqual(await verdict(wire({ to: 'mac/conv:vi-0123456789ab' })), { allowed: true, local: 'conv:vi-0123456789ab', kind: 'conversation' });
    assert.deepEqual(await verdict(wire({ to: 'mac/lane:-100_5' })), { allowed: true, local: 'lane:-100_5', kind: 'lane' });
    assert.deepEqual(await verdict(wire({ to: 'mac/claude@pa-framework' })), { allowed: true, local: 'claude@pa-framework', kind: 'mailbox' });
  });

  it('reply_to as a string, and a work peer with a work envelope', async () => {
    assert.equal((await verdict(wire({ reply_to: 'bus-aaaaaaaaaaaa' }))).allowed, true);
    assert.equal((await verdict(wire({ sender_profile: 'work' }), ctx({ peerProfile: 'work' }))).allowed, true);
  });

  it('kind absent is fine; the check does not require the field', async () => {
    const e = wire();
    delete e.kind;
    assert.equal((await verdict(e)).allowed, true);
  });
});

describe('P6 fence: one case per refusal code (scenario 6)', () => {
  it('bad-shape: not an object', async () => {
    for (const bad of [null, undefined, 'x', 5, [], [wire()]]) await refuses(bad, 'bad-shape');
  });

  it('bad-shape: kind present and not message (a receipt never enters a queue)', async () => {
    await refuses(wire({ kind: 'receipt' }), 'bad-shape');
  });

  it('bad-origin: from machine is not the spool peer', async () => {
    await refuses(wire({ from: 'other/claude@x#1' }), 'bad-origin');
  });

  it('bad-origin: unqualified from', async () => {
    await refuses(wire({ from: 'claude@pa-framework#123' }), 'bad-origin');
  });

  it('bad-origin: from that cannot be a queue name (extra slash, non-string)', async () => {
    await refuses(wire({ from: 'win/a/b' }), 'bad-origin');
    await refuses(wire({ from: 'win/../etc' }), 'bad-origin');
    await refuses(wire({ from: 42 }), 'bad-origin');
  });

  it('profile-mismatch: sender_profile contradicts the machine list', async () => {
    await refuses(wire({ sender_profile: 'work' }), 'profile-mismatch');
  });

  it('profile-mismatch: the peer has no recorded profile, so any claim is unverifiable', async () => {
    await refuses(wire(), 'profile-mismatch', ctx({ peerProfile: undefined }));
  });

  it('missing-tags: sender_profile absent', async () => {
    const e = wire();
    delete e.sender_profile;
    await refuses(e, 'missing-tags');
  });

  it('missing-tags: class absent', async () => {
    const e = wire();
    delete e.class;
    await refuses(e, 'missing-tags');
  });

  it('bad-shape: each malformed field', async () => {
    await refuses(wire({ id: 'bus-xyz' }), 'bad-shape');
    await refuses(wire({ id: undefined }), 'bad-shape');
    await refuses(wire({ to: 7 }), 'bad-shape');
    await refuses(wire({ ts: 'yesterday' }), 'bad-shape');
    await refuses(wire({ ts: 12345 }), 'bad-shape');
    await refuses(wire({ hops: -1 }), 'bad-shape');
    await refuses(wire({ hops: 1.5 }), 'bad-shape');
    await refuses(wire({ hops: '0' }), 'bad-shape');
    await refuses(wire({ hops: 7 }), 'bad-shape'); // BUS_MAX_HOPS - 1
    await refuses(wire({ body: '' }), 'bad-shape');
    await refuses(wire({ body: { text: 'x' } }), 'bad-shape');
    await refuses(wire({ reply_to: 5 }), 'bad-shape');
  });

  it('bad-shape: hops 6 is the last allowed value', async () => {
    assert.equal((await verdict(wire({ hops: 6 }))).allowed, true);
  });

  it('oversize: body over 8192 characters', async () => {
    await refuses(wire({ body: 'a'.repeat(8193) }), 'oversize');
    assert.equal((await verdict(wire({ body: 'a'.repeat(8192) }))).allowed, true);
  });

  it('class-denied: memory, secret, member-data and an unknown class', async () => {
    for (const cls of ['memory', 'secret', 'member-data', 'newsletter', '']) {
      await refuses(wire({ class: cls }), 'class-denied');
    }
  });

  it('unknown-addressee: to machine is not self', async () => {
    await refuses(wire({ to: 'win/conv:vi-0123456789ab' }), 'unknown-addressee');
    await refuses(wire({ to: 'conv:vi-0123456789ab' }), 'unknown-addressee');
  });

  it('unknown-addressee: kind outside BUS_XM_KINDS (provider task, topic, system)', async () => {
    const calls: Calls[] = [];
    for (const to of ['mac/codex:task-1', 'mac/topic:x', 'mac/pa:bus', 'mac/lane:0_5.t-17']) {
      await refuses(wire({ to }), 'unknown-addressee', ctx({}, calls));
    }
    assert.deepEqual(calls, [], 'existence is never probed for a disallowed kind');
  });

  it('unknown-addressee: the address does not exist', async () => {
    await refuses(wire({ to: 'mac/claude@pa-framework#99' }), 'unknown-addressee', ctx({}, undefined, false));
  });

  it('unknown-addressee: a member conversation reads as unknown and reveals nothing', async () => {
    const memberCtx = ctx({ addresseeExists: async (_l: string, kind: string) => kind !== 'conversation' });
    const v = await verdict(wire({ to: 'mac/conv:vi-0123456789ab' }), memberCtx);
    assert.equal(v.allowed, false);
    assert.equal(v.code, 'unknown-addressee');
    assert.ok(!/member|tenant|role/i.test(v.reason), `reason must not reveal why: ${v.reason}`);
  });

  it('unknown-addressee: an addresseeExists that throws fails closed', async () => {
    await refuses(wire(), 'unknown-addressee', ctx({ addresseeExists: async () => { throw new Error('db down'); } }));
  });

  it('secret-pattern: a token shape in the body', async () => {
    const m = await import('../src/lib/redact.js');
    m.resetRedactCache();
    await refuses(wire({ body: `use ${FAKE_SLACK_BOT_SHORT} to post` }), 'secret-pattern');
    await refuses(wire({ body: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123' }), 'secret-pattern');
  });

  it('the refusal reason never carries the body', async () => {
    const v = await verdict(wire({ body: `use ${FAKE_SLACK_BOT_SHORT} to post` }));
    assert.equal(v.code, 'secret-pattern');
    assert.ok(!v.reason.includes('xoxb'));
  });
});

describe('P6 fence: order (SPEC §3.8)', () => {
  it('breaks checks 3 and 7 (profile contradiction + denied class): profile-mismatch first', async () => {
    await refuses(wire({ sender_profile: 'work', class: 'secret' }), 'profile-mismatch');
  });

  it('breaks 2 and 3: bad-origin first', async () => {
    await refuses(wire({ from: 'other/x@y#1', sender_profile: 'work' }), 'bad-origin');
  });

  it('breaks 1 and 2: bad-shape (kind) first', async () => {
    await refuses(wire({ kind: 'receipt', from: 'other/x@y#1' }), 'bad-shape');
  });

  it('breaks 4 and 5: missing-tags beats bad-shape', async () => {
    const e = wire({ id: 'nope' });
    delete e.class;
    await refuses(e, 'missing-tags');
  });

  it('breaks 5 and 6: bad-shape beats oversize', async () => {
    await refuses(wire({ ts: 'x', body: 'a'.repeat(9000) }), 'bad-shape');
  });

  it('breaks 6 and 7: oversize beats class-denied', async () => {
    await refuses(wire({ class: 'memory', body: 'a'.repeat(9000) }), 'oversize');
  });

  it('breaks 7 and 8: class-denied beats unknown-addressee', async () => {
    await refuses(wire({ class: 'memory', to: 'mac/nope' }), 'class-denied', ctx({}, undefined, false));
  });

  it('breaks 8 and 9: unknown-addressee beats secret-pattern', async () => {
    await refuses(wire({ body: FAKE_SLACK_BOT_SHORT }), 'unknown-addressee', ctx({}, undefined, false));
  });
});
