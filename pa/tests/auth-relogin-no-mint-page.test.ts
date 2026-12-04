/**
 * 2026-10-05 auth-relogin silent-death wave (spec Fix 2) — a relogin run that
 * reaches a terminal `failed`/`timeout`/`expired` WITHOUT ever minting a sign-in
 * card pages the operator.
 *
 * 2026-10-04 evidence: two auto-relogin runs died with no OAuth URL in the debug
 * log, so no card, no push, nothing in the voice inbox — the only trace was a
 * `failed` row in `~/.pa/auth/relogin-runs.json`, which nobody reads. The page
 * is the missing half of the loop.
 *
 * Two layers, deliberately both here:
 *   - the run-state stamp (`noteMint` holder-only write + `finishRun`'s copy onto
 *     the terminal `runs[]` row) — the DURABLE record of "did this run ever show
 *     a card?";
 *   - the command's terminal-state page — the OPERATOR-FACING consequence.
 *
 * CAN-FAIL PROOF: `noteMint` is reached through a namespace import (not a typed
 * named import) on purpose, so this file COMPILES against the pre-fix module and
 * the tests FAIL at runtime instead of the build dying on a missing export. A
 * check that has only ever been seen passing proves nothing.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';
import { authCommand } from '../src/commands/auth.js';
import * as runStateModule from '../src/lib/auth/relogin-run-state.js';

type NoteMint = (provider: string, pid: number) => Promise<void>;

/** Pre-fix compatibility: `minted` is not on the record type until this wave
 *  lands, so the assertions read it through a structural cast. A typed
 *  property access would make the can-fail proof a BUILD error instead of the
 *  runtime FAIL that proves the check discriminates. */
function mintedOf(rec: unknown): unknown {
  return (rec as { minted?: unknown } | undefined)?.minted;
}

const noteMint: NoteMint | undefined = (runStateModule as { noteMint?: NoteMint }).noteMint;
const acquireRun = runStateModule.acquireRun;
const finishRun = runStateModule.finishRun;
const readRunState = runStateModule.readRunState;
const reloginRunsPath = runStateModule.reloginRunsPath;

let dir: string;
let logs: string[];
let errs: string[];
let originalLog: typeof console.log;
let originalError: typeof console.error;

interface Page {
  subject: string;
  body: string;
  opts: Record<string, unknown> | undefined;
}

/** Drives the relogin arm with every seam injected: no driver, no spawn, no
 *  ledger, no attention push. `mint` is what the fake driver calls on the io
 *  (or nothing at all — the 2026-10-04 shape). */
async function runArm(
  status: string,
  opts: { mint?: boolean; notify?: Page[]; finishRunFn?: (p: string, pid: number, o: { status: string }) => Promise<void> } = {}
): Promise<{ code: number; pages: Page[]; mints: number }> {
  const pages = opts.notify ?? [];
  let mints = 0;
  const deps: any = {
    acquireRunFn: (async () => ({ ok: true })) as any,
    finishRunFn: opts.finishRunFn ?? (async () => {}),
    clearCooldownFn: async () => ({}),
    // 2026-10-05 seams: the attention push and the mint itself. Both default
    // to the production implementations; a test injects a stub so it can COUNT
    // the pages instead of inferring them from a missing toast.
    notifyFn: async (subject: string, body: string, o?: Record<string, unknown>) => {
      pages.push({ subject, body, opts: o });
      return { toast: { ok: false }, ping: { sent: false }, webPush: { sent: 1 } };
    },
    mintRequestFn: async (input: any) => {
      mints++;
      return {
        requestId: 'ir-nomint00001',
        taskId: 'vi-nomint0001',
        tenantId: 't-test00001',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        conversationId: 'vi-nomint0001',
        shape: input?.shape,
      };
    },
    runReloginFn: (async (_profile: unknown, io: any) => {
      if (opts.mint === true) await io.mintRequest({ shape: 'S1', provider: 'agy', url: 'https://accounts.example.com/authorize' });
      return { status };
    }) as any,
  };
  const code = await authCommand(['relogin', '--provider', 'agy'], deps);
  return { code, pages, mints };
}

describe('relogin-run-state — the minted stamp (2026-10-05 no-mint wave)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('noteMint is exported', () => {
    assert.equal(typeof noteMint, 'function', 'relogin-run-state must export noteMint — this check discriminates its own absence');
  });

  it('noteMint stamps minted on the LIVE holder only', async () => {
    assert.equal(typeof noteMint, 'function', 'noteMint not landed');
    const mint = noteMint as NoteMint;
    await acquireRun('agy', { pid: process.pid, source: 'manual' });
    assert.equal(mintedOf((await readRunState()).active['agy']), undefined, 'precondition: nothing minted yet');

    await mint('agy', process.pid);

    const after = (await readRunState()).active['agy'];
    assert.equal(mintedOf(after), true, 'the holder row carries the mint proof');
    assert.equal(after?.pid, process.pid, 'the stamp never disturbs the holder fields');
    assert.equal(after?.source, 'manual');
  });

  it('noteMint from a foreign pid is a no-op, and from an absent provider is a no-op — neither throws', async () => {
    assert.equal(typeof noteMint, 'function', 'noteMint not landed');
    const mint = noteMint as NoteMint;
    await acquireRun('agy', { pid: process.pid, source: 'manual' });

    await mint('agy', 777777); // foreign pid
    await mint('codex', process.pid); // no active record for that provider
    await mint('codex', 777777);

    const state = await readRunState();
    assert.equal(mintedOf(state.active['agy']), undefined, 'a foreign pid never stamps the live holder');
    assert.equal(state.active['codex'], undefined, 'an absent provider stays absent — noteMint never acquires a slot');
  });

  it('noteMint never throws on a corrupt state file (the file is left as found)', async () => {
    assert.equal(typeof noteMint, 'function', 'noteMint not landed');
    const mint = noteMint as NoteMint;
    const { writeFileSync, readFileSync, mkdirSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    mkdirSync(dirname(reloginRunsPath()), { recursive: true });
    writeFileSync(reloginRunsPath(), '{not json', 'utf8');
    await mint('agy', process.pid); // must resolve, not reject
    assert.equal(readFileSync(reloginRunsPath(), 'utf8'), '{not json', 'a corrupt file is never clobbered by the note');
  });

  it('finishRun copies minted onto the terminal runs[] row', async () => {
    assert.equal(typeof noteMint, 'function', 'noteMint not landed');
    const mint = noteMint as NoteMint;
    await acquireRun('agy', { pid: process.pid, source: 'auto' });
    await mint('agy', process.pid);
    await finishRun('agy', process.pid, { status: 'failed' });

    const state = await readRunState();
    assert.equal(state.active['agy'], undefined, 'the slot is released');
    assert.equal(state.runs.length, 1);
    assert.equal(mintedOf(state.runs[0]), true, 'the terminal row the forensics read carries the mint proof');
    assert.equal(state.runs[0].status, 'failed');
    assert.equal(state.runs[0].source, 'auto');
  });

  it('finishRun leaves minted OFF when no mint was ever noted', async () => {
    await acquireRun('agy', { pid: process.pid, source: 'manual' });
    await finishRun('agy', process.pid, { status: 'failed' });
    const state = await readRunState();
    assert.equal(state.runs.length, 1);
    assert.equal(mintedOf(state.runs[0]), undefined, 'absence is the load-bearing signal — never write a false');
  });
});

describe('pa auth relogin — the no-mint page (2026-10-05 no-mint wave)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    logs = [];
    errs = [];
    originalLog = console.log;
    originalError = console.error;
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '));
    console.error = (...a: unknown[]) => errs.push(a.map(String).join(' '));
  });

  afterEach(async () => {
    console.log = originalLog;
    console.error = originalError;
    await cleanup(dir);
  });

  it('failed with NO mint pages exactly once, with the pinned opts and the recovery command', async () => {
    const { code, pages, mints } = await runArm('failed');
    assert.equal(code, 4, 'the exit code is unchanged by the page');
    assert.equal(mints, 0);
    assert.equal(pages.length, 1, 'exactly one page — no double-fire');
    assert.match(pages[0].subject, /^agy sign-in produced no card$/);
    assert.match(pages[0].body, /without ever showing a sign-in card/);
    assert.match(pages[0].body, /pa auth relogin --provider agy/);
    assert.deepEqual(pages[0].opts, { webPush: true, pwaCard: false, quiet: false });
  });

  it('failed AFTER a successful mint pages ZERO times', async () => {
    const { code, pages, mints } = await runArm('failed', { mint: true });
    assert.equal(code, 4);
    assert.equal(mints, 1, 'precondition: the run really did mint a card');
    assert.equal(pages.length, 0, 'a card WAS shown — paging would be a false alarm');
  });

  it('completed / already_logged_in / local_only never page', async () => {
    for (const [status, code] of [
      ['completed', 0],
      ['already_logged_in', 0],
      ['local_only', 3],
    ] as Array<[string, number]>) {
      const r = await runArm(status);
      assert.equal(r.code, code, `${status} exit code`);
      assert.equal(r.pages.length, 0, `${status} must never page`);
    }
  });

  it('timeout and expired each page once', async () => {
    for (const status of ['timeout', 'expired']) {
      const r = await runArm(status);
      assert.equal(r.code, 4, `${status} exit code`);
      assert.equal(r.pages.length, 1, `${status} without a card is exactly the silent death this wave pages`);
      assert.match(r.pages[0].subject, /^agy sign-in produced no card$/);
    }
  });

  it('a driver THROW (the 2026-10-04 shape: no URL, no card, no push) pages once', async () => {
    const pages: Page[] = [];
    const deps: any = {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: async () => ({}),
      notifyFn: async (subject: string, body: string, o?: Record<string, unknown>) => {
        pages.push({ subject, body, opts: o });
        return { webPush: { sent: 1 } };
      },
      runReloginFn: (async () => {
        throw new Error('agy exited 1 with no URL on stdout');
      }) as any,
    };
    const code = await authCommand(['relogin', '--provider', 'agy', '--source', 'auto'], deps);
    assert.equal(code, 4);
    assert.equal(pages.length, 1, 'an auto-sourced run that dies silently pages too — the unattended source is the one that goes unnoticed');
    assert.match(pages[0].subject, /^agy sign-in produced no card$/);
  });

  it('an --source auto run that mints a card never pages', async () => {
    const pages: Page[] = [];
    const deps: any = {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: async () => ({}),
      notifyFn: async (subject: string, body: string, o?: Record<string, unknown>) => {
        pages.push({ subject, body, opts: o });
        return { webPush: { sent: 1 } };
      },
      mintRequestFn: async () => ({ requestId: 'ir-x1', taskId: 'vi-x1', tenantId: 't-x1', expiresAt: '', conversationId: 'vi-x1' }),
      runReloginFn: (async (_p: unknown, io: any) => {
        await io.mintRequest({ shape: 'S1', provider: 'agy' });
        return { status: 'timeout' };
      }) as any,
    };
    const code = await authCommand(['relogin', '--provider', 'agy', '--source', 'auto'], deps);
    assert.equal(code, 4);
    assert.equal(pages.length, 0);
  });

  it('a page that REJECTS is swallowed: the command still returns its own exit code', async () => {
    const deps: any = {
      acquireRunFn: (async () => ({ ok: true })) as any,
      finishRunFn: async () => {},
      clearCooldownFn: async () => ({}),
      notifyFn: async () => {
        throw new Error('push endpoint unreachable');
      },
      runReloginFn: (async () => ({ status: 'failed' })) as any,
    };
    const code = await authCommand(['relogin', '--provider', 'agy'], deps);
    assert.equal(code, 4, 'a dead push leg never becomes a dead relogin command');
  });

  it('E2E through the REAL acquireRun/finishRun: the minted run stamps its terminal row and never pages', async () => {
    assert.equal(typeof noteMint, 'function', 'noteMint not landed');
    const pages: Page[] = [];
    let mints = 0;
    const deps: any = {
      // NO acquireRunFn / finishRunFn — the real run-state module runs, so the
      // durable `relogin-runs.json` row is written by production code.
      clearCooldownFn: async () => ({}),
      notifyFn: async (subject: string, body: string, o?: Record<string, unknown>) => {
        pages.push({ subject, body, opts: o });
        return { webPush: { sent: 1 } };
      },
      mintRequestFn: async () => {
        mints++;
        return { requestId: 'ir-e2e000001', taskId: 'vi-e2e000001', tenantId: 't-e2e000001', expiresAt: '', conversationId: 'vi-e2e000001' };
      },
      runReloginFn: (async (_p: unknown, io: any) => {
        await io.mintRequest({ shape: 'S1', provider: 'agy' });
        return { status: 'failed' };
      }) as any,
    };
    const code = await authCommand(['relogin', '--provider', 'agy'], deps);
    assert.equal(code, 4);
    assert.equal(mints, 1);
    assert.equal(pages.length, 0, 'the card was shown — no page');

    const state = await readRunState();
    assert.equal(state.active['agy'], undefined, 'the real finishRun released the slot');
    assert.equal(state.runs.length, 1, 'the real finishRun appended the terminal row');
    assert.equal(mintedOf(state.runs[0]), true, 'the terminal row is the durable answer to "did this run ever show a card?"');
    assert.equal(state.runs[0].status, 'failed');
  });

  it('E2E without a mint: the terminal row lacks minted and the operator is paged', async () => {
    const pages: Page[] = [];
    const deps: any = {
      clearCooldownFn: async () => ({}),
      notifyFn: async (subject: string, body: string, o?: Record<string, unknown>) => {
        pages.push({ subject, body, opts: o });
        return { webPush: { sent: 1 } };
      },
      runReloginFn: (async () => ({ status: 'failed' })) as any,
    };
    const code = await authCommand(['relogin', '--provider', 'agy'], deps);
    assert.equal(code, 4);
    assert.equal(pages.length, 1);

    const state = await readRunState();
    assert.equal(state.runs.length, 1);
    assert.equal(mintedOf(state.runs[0]), undefined, 'the row agrees with the page: no card was ever minted');
  });
});
