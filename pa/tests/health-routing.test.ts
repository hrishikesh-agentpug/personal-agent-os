// WP-C9 - `pa health` and `pa verify-install` report the serving rung
// (unified routing brain, phase C, SPEC 4.11). Case ids HR1..HR4, taken from
// the spec's table.
//
// Seams only, no live state: each test gets its OWN temp PA_HOME carrying a
// minimal one-worker config.yaml and NO `model_router` block, so every
// assertion reads a fresh install (the no-block rung-3 row, SPEC 2.9) and
// never the operator's real ~/.pa. The TypeSafe client state is reset and its
// key removed per test so a leaked TYPESAFE_API_KEY can never flip the row
// under assertion. HR3 captures `console.log` in-process; HR4 drives the real
// coexistence/restore probes over the temp home exactly as
// `pa/tests/verify-install.test.ts` does - the test crosses the real
// producer/consumer seam, it does not mock the probes it is checking.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkRouting, healthCommand } from '../src/commands/health.js';
import { runVerifyInstall } from '../src/commands/verify-install.js';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { resetTypeSafeClientState } from '../src/lib/typesafe-client.js';

process.env.PA_NOTIFY_DISABLED = '1';

const WORKER = {
  name: 'wa',
  command: 'node',
  args: [],
  check: 'echo ok',
  rate_limit_patterns: [],
  priority: 1,
};

let home = '';
let savedKey: string | undefined;

beforeEach(async () => {
  home = await createTempPaHome();
  // A fresh install: one worker, and NO model_router block at all. That is
  // the SPEC 2.9 "no model_router block" row (rung 3, OK).
  await createTempConfig(home, [WORKER]);
  savedKey = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  resetTypeSafeClientState();
});

afterEach(async () => {
  if (savedKey !== undefined) process.env.TYPESAFE_API_KEY = savedKey;
  else delete process.env.TYPESAFE_API_KEY;
  resetTypeSafeClientState();
  if (home) await cleanup(home);
});

describe('WP-C9 - the serving-rung rows in pa health / pa verify-install', () => {
  it('HR1 - checkRouting reports the no-block rung-3 row on a fresh config', async () => {
    assert.deepEqual(await checkRouting(), {
      name: 'routing',
      status: 'OK',
      detail: 'rung 3 — no model_router block: workers run in configured order, skipping manual-only, cooling and banned ones; constraint rules in force: none',
    });
  });

  it('HR2 - checkRouting passes the rung report through verbatim', async () => {
    assert.deepEqual(
      await checkRouting({ describeFn: async () => ({ rung: 3, status: 'WARN', detail: 'x' }) }),
      { name: 'routing', status: 'WARN', detail: 'x' },
    );
  });

  it('HR3 - healthCommand prints a routing row naming the serving rung', async () => {
    const prevNoColor = process.env.NO_COLOR;
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      await healthCommand(['--no-color']);
    } finally {
      console.log = originalLog;
      if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
      else delete process.env.NO_COLOR;
    }

    const row = logs.find((l) => /^\s*\[(OK|WARN)\]\s+routing\b/.test(l) && /rung 3 — no model_router block/.test(l));
    assert.ok(
      row,
      `no routing row among the ${logs.length} captured health lines:\n${logs.join('\n')}`,
    );
  });

  it('HR4 - runVerifyInstall reports a routing-rung check that always PASSes', async () => {
    const result = await runVerifyInstall({
      runHealth: async () => ({ failCount: 0, detail: 'ok' }),
      runSkill: async () => ({ output: 'x' }),
      runWorker: async () => ({ reply: 'a reply that is long enough' }),
      outboxDir: () => join(home, 'outbox'),
    });

    const c = result.checks.find((k) => k.id === 'routing-rung');
    assert.ok(c, `no routing-rung check among ${result.checks.map((k) => k.id).join(', ')}`);
    assert.equal(c!.status, 'PASS');
    assert.ok(
      c!.detail.startsWith('rung 3 — no model_router block'),
      `unexpected detail: ${c!.detail}`,
    );
  });
});
