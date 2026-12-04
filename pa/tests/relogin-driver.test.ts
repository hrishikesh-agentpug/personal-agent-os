/**
 * WP12 (open-bugs-fix-wave, AI-390) — the stdin-answer relogin driver's
 * re-drive timing arms, over a fake `ReloginIO` (no real spawns, no ledger,
 * no live state):
 *
 *   1. backoff between re-drives on code-window expiry — a child that died
 *      with its URL outstanding is NOT respawned immediately; the driver
 *      first holds (keeps polling the live card) for the rest of the ~60 s
 *      consent code window, then waits an escalating backoff, and only then
 *      spawns the next child. Pinned via the REQUESTED `waitRequest`
 *      durations (the production `waitRequest` honors them; the fake returns
 *      fast), never via wall-clock sleeps.
 *   2. consent-in-flight — while a minted card's URL/code is unredeemed and
 *      plausibly still in flight, the operator's answer DURING the hold is
 *      consumed (no respawn before it resolves); the answer never reaches
 *      the dead child.
 *   3. at most ONE login child — a child whose exit the run never observed
 *      is reaped (killed + waited out, bounded) before the run unwinds, and
 *      no spawn ever happens while a previously spawned child is un-reaped.
 *
 * CAN-FAIL pins (all three arms are red against the pre-WP12 driver, which
 * respawned immediately and had no orphan reap on the throw path).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runRelogin, type ReloginIO } from '../src/lib/auth/relogin-driver.js';

/* ----------------------------- fixtures ---------------------------------- */

const URL_1 = 'Visit https://example.com/auth?consent=1 to sign in';
const URL_2 = 'Visit https://example.com/auth?consent=2 to sign in';
const PROMPT = 'Paste code here >';

const PROFILE = {
  provider: 'agy',
  driver: 'stdin-answer' as const,
  shape: 'S4' as const,
  argv: ['agy', 'login'],
  url_re: 'https://example\\.com/auth\\S*',
  prompt_re: 'Paste code here',
  redrive_max: 8,
};

interface FakeChild {
  pid: number;
  stdout: AsyncIterable<string>;
  stdinWrites: string[];
  killed: boolean;
  spawnAt: number;
  waitResolvedAt?: number;
  writeStdin(text: string): void;
  wait(): Promise<{ code: number | null; signal: string | null }>;
  kill(): void;
}

let pidSeq = 5000;

/** Scripted login child. `autoExit` resolves wait() once all lines are
 *  emitted; otherwise wait() resolves only on kill() (a live child). */
function makeChild(opts: { lines?: string[]; autoExit?: boolean; exitCode?: number }): FakeChild {
  const lines = opts.lines ?? [];
  const exitCode = opts.exitCode ?? 0;
  const stdinWrites: string[] = [];
  let killed = false;
  let waitResolve: ((v: { code: number | null; signal: string | null }) => void) | undefined;
  const waitP = new Promise<{ code: number | null; signal: string | null }>((res) => {
    waitResolve = res;
  });
  const child: FakeChild = {
    pid: ++pidSeq,
    stdinWrites,
    killed: false,
    spawnAt: Date.now(),
    stdout: (async function* () {
      for (const l of lines) {
        yield l;
      }
      // Resolved SYNCHRONOUSLY at generator end — a setImmediate here races
      // the fake waitRequest's unscripted timeout inside the driver's
      // Promise.race, and under load the timer phase can run first (observed
      // as a spurious 'broker wait timeout' outcome in the test runner).
      if (opts.autoExit) waitResolve?.({ code: exitCode, signal: null });
    })(),
    writeStdin(text: string) {
      stdinWrites.push(text);
      if (opts.autoExit !== true) return; // scripted live child: the test decides the exit
      waitResolve?.({ code: exitCode, signal: null });
    },
    wait() {
      return waitP.then((r) => {
        child.waitResolvedAt = Date.now();
        return r;
      });
    },
    kill() {
      killed = true;
      child.killed = true;
      waitResolve?.({ code: null, signal: 'SIGTERM' });
    },
  };
  return child;
}

interface WaitsRow {
  requestId: string;
  timeoutSeconds?: number;
  seq: number;
  at: number;
}

function makeIo() {
  let seq = 0;
  const io = {
    calls: {
      spawns: [] as { argv: string[]; child: FakeChild; seq: number; at: number }[],
      mints: [] as Record<string, unknown>[],
      waits: [] as WaitsRow[],
      closes: [] as { requestId: string; mark: string; seq: number }[],
      notifies: [] as unknown[],
    },
    children: [] as FakeChild[],
    waitReplies: {} as Record<string, unknown>,
    _queue: [] as FakeChild[],
    spawnInteractive(): FakeChild {
      const child = io._queue.shift() ?? makeChild({ lines: [] });
      io.calls.spawns.push({ argv: ['agy', 'login'], child, seq: ++seq, at: Date.now() });
      io.children.push(child);
      return child;
    },
    async mintRequest(input: Record<string, unknown>) {
      io.calls.mints.push({ ...input, seq: ++seq });
      return {
        requestId: `ir-fake${String(io.calls.mints.length).padStart(4, '0')}`,
        taskId: 'vi-fake',
        conversationId: 'cv-fake',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
    },
    async updateRequestAuthUrl() {
      // the answered/pending-card rotation arm: refuse, so a re-drive mints
      // fresh — mirrors the pinned fake behaviour in auth-relogin.test.ts
      return { status: 'answered', changed: false };
    },
    async publishRunLink(): Promise<void> {},
    async waitRequest(requestId: string, timeoutSeconds?: number) {
      io.calls.waits.push({ requestId, timeoutSeconds, seq: ++seq, at: Date.now() });
      const scripted = io.waitReplies[requestId];
      if (scripted !== undefined) return scripted;
      // Unscripted default: 'timeout' after a short ref'd timer — wide
      // enough that a child's (microtask-resolved) exit always wins the
      // driver's Promise.race, short enough that hold polls never slow the
      // suite. The hold polls themselves rely on this resolution.
      return new Promise((resolve) => setTimeout(() => resolve({ status: 'timeout' }), 40));
    },
    async deliverAnswer(): Promise<void> {},
    async closeRequest(requestId: string, mark: 'answered' | 'expired') {
      io.calls.closes.push({ requestId, mark, seq: ++seq });
    },
    readSecretAnswer(): string {
      return '';
    },
    setEnvSecret(): void {},
    async notifyAttention(title: string, body: string) {
      io.calls.notifies.push({ title, body });
      return { ok: true };
    },
    now(): number {
      return Date.now();
    },
  };
  return io;
}

function queue(io: ReturnType<typeof makeIo>, ...children: FakeChild[]): void {
  io._queue.push(...children);
}

/** The `waitRequest` calls the driver issued for one card, in order. */
function waitsFor(io: ReturnType<typeof makeIo>, requestId: string): number[] {
  return io.calls.waits.filter((w) => w.requestId === requestId).map((w) => w.timeoutSeconds ?? -1);
}

/* -------------------------------- tests ---------------------------------- */

describe('relogin driver re-drive timing (WP12, AI-390)', () => {
  it('1. code-window expiry holds then backs off before the re-drive spawn (can-fail: immediate respawn before WP12)', async () => {
    const io = makeIo();
    const c1 = makeChild({ lines: [URL_1, PROMPT], autoExit: true, exitCode: 1 });
    const c2 = makeChild({ lines: [URL_2, PROMPT], autoExit: true, exitCode: 0 });
    queue(io, c1, c2);
    io.waitReplies['ir-fake0002'] = { status: 'answered', kind: 'secret', value: 'good-code' };

    const outcome = await runRelogin(PROFILE, io as unknown as ReloginIO, {});
    assert.equal(outcome.status, 'completed');
    assert.equal(io.calls.spawns.length, 2, 'one re-drive');

    // Card 1's poll history: the iteration's live race poll (default 300 s),
    // then the WP12 in-flight hold (rest of the 60 s code window), then the
    // first backoff step (30 s). Before WP12 there was exactly ONE poll and
    // the respawn was immediate.
    const w1 = waitsFor(io, 'ir-fake0001');
    assert.equal(w1.length, 3, `card 1 polls: ${JSON.stringify(w1)}`);
    assert.equal(w1[0], 300, 'the first poll is the iteration race poll');
    assert.ok(w1[1] >= 55 && w1[1] <= 60, `in-flight hold must cover the rest of the 60 s window, got ${w1[1]}s`);
    assert.equal(w1[2], 30, `first backoff step must be 30 s, got ${w1[2]}s`);

    // Ordering: no respawn until BOTH hold polls were consumed.
    const holdSeqs = io.calls.waits.filter((w) => w.requestId === 'ir-fake0001').map((w) => w.seq);
    assert.ok(
      io.calls.spawns[1].seq > Math.max(...holdSeqs),
      'the second child must spawn only after the hold polls returned'
    );
    const deadChildWrites = io.children[0].stdinWrites.length;
    assert.equal(deadChildWrites, 0, 'no write into the expired child');
  });

  it('2. consecutive expiry re-drives escalate the backoff (30s -> 60s -> 120s)', async () => {
    const io = makeIo();
    const children = [
      makeChild({ lines: [URL_1, PROMPT], autoExit: true, exitCode: 1 }),
      makeChild({ lines: [URL_2, PROMPT], autoExit: true, exitCode: 1 }),
      makeChild({ lines: [URL_1 + '&x=3', PROMPT], autoExit: true, exitCode: 1 }),
      makeChild({ lines: [URL_2 + '&x=4', PROMPT], autoExit: true, exitCode: 1 }),
    ];
    queue(io, ...children);

    const outcome = await runRelogin({ ...PROFILE, redrive_max: 3 }, io as unknown as ReloginIO, {});
    assert.equal(outcome.status, 'failed');
    assert.equal(io.calls.spawns.length, 4, 'budget 3 bounds the run at 4 children');
    const steps = [waitsFor(io, 'ir-fake0001'), waitsFor(io, 'ir-fake0002'), waitsFor(io, 'ir-fake0003')];
    assert.equal(steps[0][2], 30, `first expiry backoff: ${JSON.stringify(steps[0])}`);
    assert.equal(steps[1][2], 60, `second expiry backoff doubles: ${JSON.stringify(steps[1])}`);
    assert.equal(steps[2][2], 120, `third expiry backoff doubles again: ${JSON.stringify(steps[2])}`);
  });

  it('3. consent-in-flight: an answer arriving during the hold is consumed BEFORE any respawn (can-fail: respawn raced the answer before WP12)', async () => {
    const io = makeIo();
    const c1 = makeChild({ lines: [URL_1, PROMPT], autoExit: true, exitCode: 1 });
    const c2 = makeChild({ lines: [URL_2, PROMPT], autoExit: true, exitCode: 0 });
    queue(io, c1, c2);
    let answeredAt = 0;
    const answerP = new Promise((resolve) =>
      setTimeout(() => {
        answeredAt = Date.now();
        resolve({ status: 'answered', kind: 'secret', value: 'late-paste' });
      }, 100)
    );
    io.waitReplies['ir-fake0001'] = answerP;
    io.waitReplies['ir-fake0002'] = { status: 'answered', kind: 'secret', value: 'fresh-code' };

    const outcome = await runRelogin(PROFILE, io as unknown as ReloginIO, {});
    assert.equal(outcome.status, 'completed');
    assert.equal(io.calls.spawns.length, 2);
    // The hold re-polled the live card and consumed the in-flight answer
    // (before WP12 the driver never polled again after the race).
    assert.ok(waitsFor(io, 'ir-fake0001').length >= 2, 'the hold must re-poll the live card');
    await answerP; // the timer has fired; answeredAt is final before the ordering assert
    // The hold kept polling the live card; the second child exists only
    // AFTER the in-flight answer was consumed.
    assert.ok(
      io.calls.spawns[1].at >= answeredAt,
      `respawn at ${io.calls.spawns[1].at} must not precede the in-flight answer at ${answeredAt}`
    );
    assert.equal(io.children[0].stdinWrites.length, 0, 'the late answer never reaches the dead child');
    assert.ok(!JSON.stringify(outcome).includes('late-paste'), 'secret hygiene: the held answer never surfaces');
  });

  it('4. orphan present: a still-live child is reaped when the run unwinds (can-fail: the throw path leaked the child before WP12)', async () => {
    const io = makeIo();
    const c1 = makeChild({ lines: [URL_1, PROMPT] }); // no autoExit — alive when the run dies
    queue(io, c1);
    io.waitRequest = async (): Promise<never> => {
      throw new Error('broker down');
    };

    const outcome = await runRelogin(PROFILE, io as unknown as ReloginIO, {});
    assert.equal(outcome.status, 'failed');
    assert.equal(io.calls.spawns.length, 1, 'no respawn after the unwind');
    assert.equal(c1.killed, true, 'the live child must be reaped, never orphaned past the run');
  });

  it('6. answered card + budget exhausted: the answered card is never closed (AI-435; can-fail: the tail closeQuiet rewrote answered as expired)', async () => {
    const io = makeIo();
    const c1 = makeChild({ lines: [URL_1, PROMPT], autoExit: true, exitCode: 1 });
    queue(io, c1);
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'code-that-fails' };

    const outcome = await runRelogin({ ...PROFILE, redrive_max: 0 }, io as unknown as ReloginIO, {});
    assert.equal(outcome.status, 'failed', 'the child rejected the pasted code and the budget is spent');
    assert.equal(io.calls.spawns.length, 1, 'budget 0 bounds the run at one child — no re-drive');
    const closes = io.calls.closes.filter((c) => c.requestId === 'ir-fake0001');
    assert.equal(
      closes.length,
      0,
      `the operator's ANSWERED card must never be closed after the answer resolved the ledger row ` +
        `(got closes: ${JSON.stringify(io.calls.closes)})`,
    );
  });

  it('7. mint args carry NEITHER freshConversation NOR conversationId (AI-386; can-fail: run-scoped conversations piled up per run)', async () => {
    const io = makeIo();
    const c1 = makeChild({ lines: [URL_1, PROMPT], autoExit: true, exitCode: 1 });
    queue(io, c1);
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', value: 'code-that-fails' };

    await runRelogin({ ...PROFILE, redrive_max: 0 }, io as unknown as ReloginIO, {});
    assert.ok(io.calls.mints.length >= 1, 'the run minted at least one card');
    for (const m of io.calls.mints) {
      assert.ok(!('freshConversation' in m), `mint must not force a fresh conversation: ${JSON.stringify(m)}`);
      assert.ok(!('conversationId' in m), `mint must not pin a run conversation: ${JSON.stringify(m)}`);
    }
  });

  it('8. answered card + unreadable answer pointer: the answered card is never closed (AI-435 sibling; can-fail: the pointer-unreadable tail closeQuiet rewrote answered as expired)', async () => {
    const io = makeIo();
    const c1 = makeChild({ lines: [URL_1, PROMPT], autoExit: true, exitCode: 0 });
    queue(io, c1);
    io.waitReplies['ir-fake0001'] = { status: 'answered', kind: 'secret', pointer: '/tmp/answer-pointer' };
    io.readSecretAnswer = (): string => {
      throw new Error('pointer unreadable');
    };

    const outcome = await runRelogin(PROFILE, io as unknown as ReloginIO, {});
    assert.equal(outcome.status, 'failed', 'the answer pointer could not be read');
    const closes = io.calls.closes.filter((c) => c.requestId === 'ir-fake0001');
    assert.equal(
      closes.length,
      0,
      `the operator's ANSWERED card must never be closed, even when its pointer read throws — ` +
        `run.settled went up at the top of the answered branch (got closes: ${JSON.stringify(io.calls.closes)})`,
    );
  });

  it('5. at most one child: every respawn happens after the previous child was reaped', async () => {
    const io = makeIo();
    const children = [
      makeChild({ lines: [URL_1, PROMPT], autoExit: true, exitCode: 1 }),
      makeChild({ lines: [URL_2, PROMPT], autoExit: true, exitCode: 1 }),
      makeChild({ lines: [URL_1 + '&x=3', PROMPT], autoExit: true, exitCode: 1 }),
    ];
    queue(io, ...children);

    const outcome = await runRelogin({ ...PROFILE, redrive_max: 2 }, io as unknown as ReloginIO, {});
    assert.equal(outcome.status, 'failed');
    assert.equal(io.calls.spawns.length, 3);
    for (let k = 1; k < io.calls.spawns.length; k++) {
      const prev = io.calls.spawns[k - 1].child;
      const spawnAt = io.calls.spawns[k].at;
      assert.ok(
        (prev.waitResolvedAt !== undefined && prev.waitResolvedAt <= spawnAt) || prev.killed,
        `spawn #${k + 1} must happen only after child #${k} was reaped (exit observed or killed)`
      );
    }
  });
});
