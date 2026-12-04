// Devin usage as a quota source (2026-11-15). The Models page showed no usage
// for devin — it had no quota source, only "estimate-only" — while every other
// subscription CLI showed its windows. The ONE shape bound here is the status
// line recorded in the run-time fixture below (Devin CLI
// v3000.11.228): the session-start status line
//     Pro · 91% remaining (resets in 15h 57m)
// driven through the REAL parser, the REAL spawn poller (against the provided
// POSIX stub) and the REAL quota-poll job into a REAL quota-state file.
// Fixture provenance (verifier note 2026-11-16): the original capture never
// reached this tree — recorded-usage.txt is RECONSTRUCTED from the status
// line quoted throughout the integration diff (its own header discloses
// this). The parser is shape-strict and fail-closed, so the bound is the
// WORDING, not the bytes; the live-machine mapping was verified separately
// (pa/scripts/devin-usage-print.py, banner ground truth 2026-11-16).
//
// Fixed clock NOW passed through every seam — never Date.now().

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { parseDevinUsage, pollDevinUsage } from '../src/lib/model-router/quota-sources.js';
import { computeHeadroom, readQuotaStates } from '../src/lib/model-router/quota-headroom.js';
import { runQuotaPoll } from '../src/lib/maintenance/jobs/quota-poll.js';
import type { PaConfig, WorkerQuotaConfig } from '../src/types.js';

const NOW = new Date('2026-11-15T16:03:00Z').getTime();
const NOW_ISO = '2026-11-15T16:03:00.000Z';
const MIN_MS = 60_000;
const H_MS = 60 * MIN_MS;

// The fixture is built at run time (no checked-in capture to depend on): the
// reconstructed status-line capture plus a POSIX stub that prints it.
const FIXTURE_DIR = mkdtempSync(join(tmpdir(), 'devin-usage-fixture-'));
const RECORDED = [
  '# reconstructed capture of the Devin CLI session-start status line (v3000.11.228)',
  'Pro · 91% remaining (resets in 15h 57m)',
  'model: Example Model High',
  'version: v3000.11.228',
  '',
].join('\n');
writeFileSync(join(FIXTURE_DIR, 'recorded-usage.txt'), RECORDED, 'utf8');
const STUB = join(FIXTURE_DIR, 'devin-usage.stub.sh');
writeFileSync(STUB, '#!/bin/sh\ncat "$(dirname "$0")/recorded-usage.txt"\n', 'utf8');
chmodSync(STUB, 0o755);
after(() => { rmSync(FIXTURE_DIR, { recursive: true, force: true }); });

function fakeSpawn(stdout: string, exitCode: number, seen?: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }>): typeof import('node:child_process').spawn {
  return ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    seen?.push({ cmd, args, opts });
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    child.pid = 4243;
    child.stdout = new Readable({ read() { /* pushed on next tick */ } });
    child.stderr = new Readable({ read() { /* pushed on next tick */ } });
    child.kill = () => true;
    setImmediate(() => {
      (child.stdout as Readable).push(stdout);
      (child.stdout as Readable).push(null);
      (child.stderr as Readable).push(null);
      child.emit('close', exitCode);
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
}

let tmpHome = '';
beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'devin-usage-pahome-'));
  process.env.PA_HOME = tmpHome;
});
afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('parseDevinUsage — the real recorded capture', () => {
  it('maps "Pro · 91% remaining (resets in 15h 57m)" to one measured window', () => {
    const file = parseDevinUsage(RECORDED, NOW);
    assert.equal(file.error, undefined);
    assert.equal(file.source, 'provider-api');
    assert.equal(file.confidence, 'measured');
    assert.equal(file.at, NOW_ISO);
    assert.deepEqual(file.windows, [{
      minutes: 0, // the line states the reset, never the window length
      label: 'Pro',
      usedPct: 9, // REMAINING 91 → used 9 — never the inverted reading
      resetsAt: new Date(NOW + 15 * H_MS + 57 * MIN_MS).toISOString(),
      scope: 'paid',
    }]);
    assert.equal(file.headroom, 0.91);
  });

  it('the fixture comment lines and the model:/version: lines never become windows', () => {
    const file = parseDevinUsage(RECORDED, NOW);
    assert.equal(file.windows.length, 1);
    assert.ok(!file.windows.some((w) => /model|version|capture/i.test(w.label)));
  });

  it('a terminal-rendered line (ANSI colour codes, CRLF) parses the same', () => {
    const tty = '\u001b[2m\u001b[36mPro\u001b[0m \u001b[2m·\u001b[0m 91% remaining (resets in 15h 57m)\r\nmodel: DeepSeek V4.1 Flash High\r\n';
    const file = parseDevinUsage(tty, NOW);
    assert.equal(file.windows.length, 1);
    assert.equal(file.windows[0].label, 'Pro');
    assert.equal(file.windows[0].usedPct, 9);
  });
});

describe('parseDevinUsage — fail-closed edges', () => {
  const line = (s: string): string => `${s}\nversion: v3000.11.228\n`;

  it('0% remaining is a spent window: usedPct 100, headroom 0', () => {
    const file = parseDevinUsage(line('Pro · 0% remaining (resets in 2h 5m)'), NOW);
    assert.equal(file.windows[0].usedPct, 100);
    assert.equal(file.headroom, 0);
  });

  it('a remaining figure above 100 fails the whole file (bad-body)', () => {
    const file = parseDevinUsage(line('Pro · 140% remaining (resets in 2h)'), NOW);
    assert.equal(file.error, 'bad-body');
    assert.deepEqual(file.windows, []);
    assert.equal(file.headroom, 'unknown');
  });

  it('a "used" phrasing is NOT accepted on a guess — it would invert the number', () => {
    const file = parseDevinUsage(line('Pro · 9% used (resets in 15h 57m)'), NOW);
    assert.equal(file.error, 'no-quota-fields');
  });

  it('empty stdout is spawn-failed; output with no status line is no-quota-fields', () => {
    assert.equal(parseDevinUsage('', NOW).error, 'spawn-failed');
    assert.equal(parseDevinUsage('   \n', NOW).error, 'spawn-failed');
    assert.equal(parseDevinUsage('model: SWE-2 High\nversion: v3000.11.228\n', NOW).error, 'no-quota-fields');
  });

  it('an unreadable reset keeps the reading with resetsAt null, never an invented expiry', () => {
    const file = parseDevinUsage(line('Pro · 40% remaining (resets in a while)'), NOW);
    assert.equal(file.error, undefined);
    assert.equal(file.windows[0].usedPct, 60);
    assert.equal(file.windows[0].resetsAt, null);
  });

  it('compact and day durations: "15h57m", "3d 4h", "45m"', () => {
    const at = (d: string): string | null => parseDevinUsage(line(`Pro · 50% remaining (resets in ${d})`), NOW).windows[0].resetsAt;
    assert.equal(at('15h57m'), new Date(NOW + 15 * H_MS + 57 * MIN_MS).toISOString());
    assert.equal(at('3d 4h'), new Date(NOW + 76 * H_MS).toISOString());
    assert.equal(at('45m'), new Date(NOW + 45 * MIN_MS).toISOString());
  });

  it('one window per label, newest render wins; distinct labels stay distinct', () => {
    const out = [
      'Pro · 91% remaining (resets in 15h 57m)',
      'Pro · 88% remaining (resets in 15h 40m)',
      'Teams · 50% remaining (resets in 2d)',
    ].join('\n');
    const file = parseDevinUsage(out, NOW);
    assert.deepEqual(file.windows.map((w) => [w.label, w.usedPct]), [['Pro', 12], ['Teams', 50]]);
    assert.ok(file.windows.every((w) => w.scope === 'paid'));
  });
});

describe('pollDevinUsage', () => {
  const q: WorkerQuotaConfig = { source: 'devin-usage', command: ['devin-usage-capture', '--plain'] };

  it('NO command ⇒ no-command, and nothing is spawned (no guessed `devin -p /usage`)', async () => {
    const seen: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const file = await pollDevinUsage('devin', { source: 'devin-usage' }, { spawnFn: fakeSpawn(RECORDED, 0, seen), nowFn: () => NOW });
    assert.equal(file.error, 'no-command');
    assert.equal(file.worker, 'devin');
    assert.equal(seen.length, 0, 'no process may be started without an explicit command');
  });

  it('spawns exactly the configured argv — no shell, hidden window — and stamps the worker', async () => {
    const seen: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const file = await pollDevinUsage('devin', q, { spawnFn: fakeSpawn(RECORDED, 0, seen), nowFn: () => NOW });
    assert.equal(seen[0].cmd, 'devin-usage-capture');
    assert.deepEqual(seen[0].args, ['--plain']);
    assert.equal(seen[0].opts.shell, false);
    assert.equal(seen[0].opts.windowsHide, true);
    assert.equal(file.worker, 'devin');
    assert.equal(file.headroom, 0.91);
  });

  it('a non-zero exit is spawn-failed', async () => {
    const file = await pollDevinUsage('devin', q, { spawnFn: fakeSpawn(RECORDED, 1), nowFn: () => NOW });
    assert.equal(file.error, 'spawn-failed');
    assert.deepEqual(file.windows, []);
  });

  it('end to end through the provided stub script (real child process)', { skip: process.platform === 'win32' || !existsSync('/bin/sh') }, async () => {
    const file = await pollDevinUsage('devin', { source: 'devin-usage', command: ['sh', STUB] }, { nowFn: () => NOW });
    assert.equal(file.error, undefined);
    assert.deepEqual(file.windows.map((w) => [w.label, w.usedPct, w.scope]), [['Pro', 9, 'paid']]);
    assert.equal(file.headroom, 0.91);
  });
});

describe('quota-poll job: devin-usage', () => {
  function config(workers: unknown[]): PaConfig {
    return { workers, bg_tasks: { alert_seconds: 0, alert_repeat_seconds: 0 } } as unknown as PaConfig;
  }

  it('a due devin-usage worker is polled through pollDevinUsage and its file lands in quota-state', async () => {
    const polled: string[] = [];
    const result = await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([{
          name: 'devin', command: 'devin', args: [], check: 'devin version', rate_limit_patterns: [], priority: 5,
          quota: { source: 'devin-usage', command: ['devin-usage-capture'], poll_every_minutes: 15 },
        }]),
        pollDevinUsageFn: async (w, quota) => {
          polled.push(w);
          return pollDevinUsage(w, quota, { spawnFn: fakeSpawn(RECORDED, 0), nowFn: () => NOW });
        },
        consultMeasuredFn: async () => ({ retired: [], kept: [] }),
      },
    );
    assert.deepEqual(polled, ['devin']);
    assert.deepEqual((result.detail as { polled: Record<string, string> }).polled, { devin: 'devin-usage' });
    const files = await readQuotaStates(join(tmpHome, 'quota-state'));
    assert.ok(files.devin, 'quota-state/devin.json written');
    assert.equal(files.devin.windows[0].label, 'Pro');
    assert.equal(files.devin.windows[0].scope, 'paid');
    assert.equal(computeHeadroom(files.devin, NOW), 0.91);
  });
});
