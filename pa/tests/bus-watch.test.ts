import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  sendBusMessage,
  touchBusCursor,
  readBusCursor,
  markBusRead,
  markBusDelivered,
  listBusMessages,
  unseenBusMessages,
  _resetBusQueueForTest,
} from '../src/lib/bus-queue.js';
import { busCommand } from '../src/commands/bus.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function captureConsole(): { out: string[]; err: string[]; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => { out.push(a.map((x) => String(x)).join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.map((x) => String(x)).join(' ')); };
  return {
    out,
    err,
    restore: () => { console.log = origLog; console.error = origErr; },
  };
}

describe('bus watch', () => {
  let dir: string;
  const addr = 'claude@repo#7';

  beforeEach(async () => {
    dir = await createTempPaHome();
    _resetBusQueueForTest();
  });

  afterEach(async () => {
    _resetBusQueueForTest();
    await cleanup(dir);
  });

  it('watch exits 0 and prints the exact UNREAD lines when unseen mail exists', async () => {
    const { id } = await sendBusMessage({ from: 'peer@repo', to: addr, body: 'wake up' });
    const env = (await listBusMessages(addr))[0];
    const cap = captureConsole();
    let code: number;
    try {
      code = await busCommand(['watch', addr, '--timeout', '2']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    assert.equal(cap.out[0], `UNREAD 1 for ${addr}`);
    assert.equal(cap.out[1], `${id}  from=peer@repo  ts=${env.ts}`);
  });

  it('watch does not fire for mail this address already read', async () => {
    const e1 = await sendBusMessage({ from: 'peer@repo', to: addr, body: 'already yours' });
    await markBusRead(addr, e1.id, addr);
    const e2 = await sendBusMessage({ from: 'peer@repo', to: addr, body: 'fresh' });
    const cap = captureConsole();
    let code: number;
    try {
      code = await busCommand(['watch', addr, '--timeout', '2']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    assert.equal(cap.out[0], `UNREAD 1 for ${addr}`, 'only the unread envelope counts');
    assert.ok(cap.out[1].startsWith(`${e2.id}  `), 'the surviving envelope is the unread one');
  });

  it('watch does not fire for mail in the cursor delivered ring', async () => {
    const e1 = await sendBusMessage({ from: 'peer@repo', to: addr, body: 'already injected' });
    await touchBusCursor(addr, 'hook', process.pid);
    await markBusDelivered(addr, [e1.id]);
    const e2 = await sendBusMessage({ from: 'peer@repo', to: addr, body: 'fresh' });
    const cap = captureConsole();
    let code: number;
    try {
      code = await busCommand(['watch', addr, '--timeout', '2']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    assert.equal(cap.out[0], `UNREAD 1 for ${addr}`, 'only the ring-absent envelope counts');
    assert.ok(cap.out[1].startsWith(`${e2.id}  `));
  });

  it('a foreign reader receipt does not hide mail', async () => {
    const e1 = await sendBusMessage({ from: 'peer@repo', to: addr, body: 'foreign read' });
    await markBusRead(addr, e1.id, 'other@x');
    const cap = captureConsole();
    let code: number;
    try {
      code = await busCommand(['watch', addr, '--timeout', '2']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    assert.equal(cap.out[0], `UNREAD 1 for ${addr}`, 'another reader receipt keeps it unseen for us');
  });

  it('watch times out with the HEARTBEAT line and exit 1 on an empty queue', async () => {
    const cap = captureConsole();
    const t0 = Date.now();
    let code: number;
    try {
      code = await busCommand(['watch', addr, '--timeout', '1']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 1);
    const line = cap.out.join('\n');
    assert.ok(line.startsWith('HEARTBEAT '), `exact prefix, got: ${line}`);
    assert.ok(line.endsWith(' re-arm'), `exact suffix, got: ${line}`);
    assert.ok(line.includes(`${addr} no unseen mail after 1s`), `heartbeat names address+seconds, got: ${line}`);
    assert.ok(Date.now() - t0 < 5000, 'fires near the 1s deadline, not later');
  });

  it('watch output never contains envelope body text', async () => {
    await sendBusMessage({
      from: 'peer@repo',
      to: addr,
      body: 'PA-WATCH-BODY-LEAK-MARKER do not print',
    });
    const cap = captureConsole();
    let code: number;
    try {
      code = await busCommand(['watch', addr, '--timeout', '2']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    const joined = cap.out.join('\n');
    assert.ok(joined.includes(`UNREAD 1 for ${addr}`), 'the envelope IS counted (no vacuous pass)');
    assert.ok(!joined.includes('PA-WATCH-BODY-LEAK-MARKER'), 'body text never reaches stdout');
    assert.ok(!cap.err.join('\n').includes('PA-WATCH-BODY-LEAK-MARKER'), 'body text never reaches stderr');
  });

  it('watch wakes on a file appended after start', async () => {
    const cap = captureConsole();
    const t0 = Date.now();
    let code: number;
    try {
      const runP = busCommand(['watch', addr, '--timeout', '8']);
      await delay(500);
      await sendBusMessage({ from: 'peer@repo', to: addr, body: 'late arrival' });
      code = await runP;
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    assert.ok(Date.now() - t0 < 7000, 'woke on the append, well before the 8s deadline');
    assert.equal(cap.out[0], `UNREAD 1 for ${addr}`);
    assert.ok(!cap.out.join('\n').includes('HEARTBEAT'), 'no heartbeat on a waking run');
  });

  it('watch touches the cursor with event wait', async () => {
    const cap = captureConsole();
    try {
      await busCommand(['watch', addr, '--timeout', '1']);
    } finally {
      cap.restore();
    }
    const cursor = await readBusCursor(addr);
    assert.equal(cursor?.last_event, 'wait');
    assert.equal(cursor?.pid, process.pid);
  });

  it('watch rejects an invalid address with exit 1', async () => {
    const cap = captureConsole();
    let code: number;
    try {
      code = await busCommand(['watch', 'not an address']);
    } finally {
      cap.restore();
    }
    assert.equal(code, 1);
    assert.ok(cap.err.join('\n').includes('Usage: pa bus watch'), 'usage goes to stderr');
    assert.equal(cap.out.length, 0, 'nothing on stdout');
  });

  it('--timeout 0 exits on mail arrival, never on the default deadline', async () => {
    const cap = captureConsole();
    const t0 = Date.now();
    let code: number;
    try {
      const runP = busCommand(['watch', addr, '--timeout', '0']);
      await delay(1500);
      await sendBusMessage({ from: 'peer@repo', to: addr, body: 'no-deadline wake' });
      code = await runP;
    } finally {
      cap.restore();
    }
    assert.equal(code, 0);
    assert.ok(Date.now() - t0 < 60_000, 'exited on arrival, not the 1800s default');
    assert.equal(cap.out[0], `UNREAD 1 for ${addr}`);
    assert.ok(!cap.out.join('\n').includes('HEARTBEAT'), 'no deadline fired');
  });

  it('unseenBusMessages filters readBy and the delivered ring and tolerates absent queue/cursor', async () => {
    const a = 'claude@repo#21';
    // Absent queue AND absent cursor → [].
    assert.deepEqual(await unseenBusMessages(a), []);
    // Invalid address → [] (never throws).
    assert.deepEqual(await unseenBusMessages('not valid!'), []);
    // One seeded queue: read-by-owner and ring-recorded hide; fresh survives.
    const e1 = await sendBusMessage({ from: 'peer@x', to: a, body: 'read by owner' });
    const e2 = await sendBusMessage({ from: 'peer@x', to: a, body: 'delivered to session' });
    const e3 = await sendBusMessage({ from: 'peer@x', to: a, body: 'fresh' });
    await markBusRead(a, e1.id, a);
    await touchBusCursor(a, 'hook', 1);
    await markBusDelivered(a, [e2.id]);
    const unseen = await unseenBusMessages(a);
    assert.deepEqual(unseen.map((e) => e.id), [e3.id], 'only the never-surfaced envelope survives');
  });
});
