// Codex stream quota-window recorder tests (routing-policy-as-prose WP-RP5,
// SPEC §4.8 + §2.10 stream row). Two halves:
//   * pure parser rows — every bucket of one `token_count` event's
//     `rate_limits` object, classified by `window_minutes` and NEVER by the
//     key name (refutes C2/C8); and
//   * the worker-exec E2E — a real dispatch against a real NDJSON stub
//     emitting a codex `event_msg`/`token_count` line, over a temp PA_HOME,
//     writing `quota-state/codex.json` with `source: 'stream'` only while a
//     `model_router` block exists.
// Parser tests run on the fixed fixture clock; live state is never touched.

import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  codexWindowsFromRateLimits,
  codexQuotaStateFromWindows,
  type CodexRateLimitWindow,
} from '../src/rate-limits-codex.js';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { executeWorker } from '../src/workers.js';
import type { WorkerConfig } from '../src/types.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();
// Resets well after NOW, in unix SECONDS (the stream dialect's unit).
const FUTURE_S = Math.floor(NOW / 1000) + 3600;

describe('codexWindowsFromRateLimits', () => {
  it('reads the single primary bucket of a typical stream event', () => {
    const ws = codexWindowsFromRateLimits({
      primary: { used_percent: 12, window_minutes: 10080, resets_at: FUTURE_S },
      secondary: null,
    });
    assert.equal(ws.length, 1);
    assert.deepEqual(ws[0], {
      label: 'primary',
      usedPercent: 12,
      windowMinutes: 10080,
      resetsAt: FUTURE_S,
    });
  });

  it('reads EVERY bucket of a multi-window object, keyed by name and sized by window_minutes', () => {
    const ws = codexWindowsFromRateLimits({
      codex: { used_percent: 5, window_minutes: 15, resets_at: FUTURE_S },
      codex_other: { used_percent: 9, window_minutes: 60, resets_at: FUTURE_S },
    });
    assert.deepEqual(ws.map((w) => w.label), ['codex', 'codex_other']);
    // Classification is by window_minutes, never by the key: the 15-minute
    // bucket reads as 15 and the 60-minute bucket as 60, in that order.
    assert.deepEqual(ws.map((w) => w.windowMinutes), [15, 60]);
    assert.deepEqual(ws.map((w) => w.usedPercent), [5, 9]);
  });

  it('skips a bucket missing resets_at and keeps the others', () => {
    const ws = codexWindowsFromRateLimits({
      codex: { used_percent: 5, window_minutes: 15, resets_at: FUTURE_S },
      codex_other: { used_percent: 9, window_minutes: 60 },
    });
    assert.deepEqual(ws.map((w) => w.label), ['codex']);
  });

  it('skips null buckets, non-numeric fields and non-objects', () => {
    assert.deepEqual(
      codexWindowsFromRateLimits({
        secondary: null,
        tertiary: 'nope',
        quaternary: { used_percent: '5', window_minutes: 15, resets_at: FUTURE_S },
        quinary: { used_percent: 5, window_minutes: 15, resets_at: `${FUTURE_S}` },
      }),
      [],
    );
  });

  it('does NOT accept the app-server camelCase field names (usedPercent/windowDurationMins/resetsAt)', () => {
    const ws = codexWindowsFromRateLimits({
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: FUTURE_S },
    });
    assert.deepEqual(ws, [], 'this parser reads the STREAM snake_case dialect only');
  });

  it('tolerates non-object input (null, array, string, number)', () => {
    for (const bad of [null, undefined, [], 'primary', 7, true]) {
      assert.deepEqual(codexWindowsFromRateLimits(bad), []);
    }
  });
});

describe('codexQuotaStateFromWindows', () => {
  function win(overrides: Partial<CodexRateLimitWindow> = {}): CodexRateLimitWindow {
    return { label: 'primary', usedPercent: 12, windowMinutes: 10080, resetsAt: FUTURE_S, ...overrides };
  }

  it('maps stream windows onto the PT7 file with source stream / confidence measured', () => {
    const file = codexQuotaStateFromWindows([win()], NOW);
    assert.equal(file.schemaVersion, 1);
    assert.equal(file.worker, 'codex');
    assert.equal(file.at, new Date(NOW).toISOString());
    assert.equal(file.source, 'stream');
    assert.equal(file.confidence, 'measured');
    assert.deepEqual(file.windows, [
      {
        minutes: 10080,
        label: 'primary',
        usedPct: 12,
        resetsAt: new Date(FUTURE_S * 1000).toISOString(),
      },
    ]);
  });

  it('headroom 0.88 for a single 12% window', () => {
    assert.equal(codexQuotaStateFromWindows([win()], NOW).headroom, 0.88);
  });

  it('headroom is driven by the most-used live window across every bucket', () => {
    const file = codexQuotaStateFromWindows(
      [win({ label: 'codex', usedPercent: 5, windowMinutes: 15 }), win({ label: 'codex_other', usedPercent: 40, windowMinutes: 60 })],
      NOW,
    );
    assert.equal(file.windows.length, 2);
    assert.equal(file.headroom, 0.6);
  });

  it('no windows → unknown headroom, never a guess', () => {
    const file = codexQuotaStateFromWindows([], NOW);
    assert.deepEqual(file.windows, []);
    assert.equal(file.headroom, 'unknown');
  });

  it('a window whose reset already passed is dropped by computeHeadroom', () => {
    const past = Math.floor(NOW / 1000) - 60;
    const file = codexQuotaStateFromWindows([win({ resetsAt: past })], NOW);
    assert.equal(file.windows.length, 1, 'the window is still recorded');
    assert.equal(file.headroom, 'unknown', 'but it cannot be live, so headroom is unknown');
  });
});

// --- E2E: the real worker-exec path writes quota-state/codex.json ---

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  await createTempSecrets(tempDir, '');
  scriptDir = join(tmpdir(), `pa-test-codex-quota-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
});

function codexWorker(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    name: 'codex',
    command: 'echo',
    args: ['ok'],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: 1,
    input_mode: 'stdin-text',
    check_timeout: 5,
    output_format: 'stream-json',
    ...overrides,
  };
}

// A real Node process emitting the codex stream-json dialect. `trailingNewline`
// picks which of the two inline parse sites sees the token_count line: with a
// terminating newline it goes through the per-line stream handler, without one
// it survives to the trailing-buffer flush at child close.
async function writeCodexStub(name: string, rateLimits: unknown, trailingNewline = true): Promise<{ command: string; args: string[] }> {
  const path = join(scriptDir, `${name}.mjs`);
  const line = JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 3, output_tokens: 2 } },
      rate_limits: rateLimits,
    },
  });
  const content = `${line}${trailingNewline ? '\n' : ''}`;
  await writeFile(path, `process.stdout.write(${JSON.stringify(content)});\nprocess.exit(0);\n`, 'utf8');
  return { command: `"${process.execPath}"`, args: [path] };
}

function resetSecondsFromNow(offsetMs: number): number {
  return Math.floor((Date.now() + offsetMs) / 1000);
}

const BLOCK_CONFIG = [
  'workers:',
  '  - name: codex',
  '    command: "echo"',
  '    args: ["ok"]',
  '    check: "echo ok"',
  'model_router:',
  '  sticky: false',
].join('\n');

const NO_BLOCK_CONFIG = BLOCK_CONFIG.replace('\nmodel_router:\n  sticky: false', '');

async function seedConfig(yaml: string): Promise<void> {
  await writeFile(join(tempDir, 'config.yaml'), yaml + '\n', 'utf8');
}

function quotaFilePath(): string {
  return join(tempDir, 'quota-state', 'codex.json');
}

// The quota write is fire-and-forget — poll until it lands or give up.
async function waitForFile(path: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return existsSync(path);
}

describe('worker-exec codex stream windows → quota-state/codex.json', () => {
  for (const [label, trailingNewline] of [['line stream', true], ['trailing buffer', false]] as const) {
    it(`records BOTH codex windows from one token_count line (${label})`, async () => {
      await seedConfig(BLOCK_CONFIG);
      const stub = await writeCodexStub(
        `two-windows-${trailingNewline ? 'nl' : 'nonl'}`,
        {
          primary: { used_percent: 12, window_minutes: 300, resets_at: resetSecondsFromNow(3600_000) },
          codex_other: { used_percent: 40, window_minutes: 10080, resets_at: resetSecondsFromNow(6 * 3600_000) },
          codex_min: { used_percent: 3, window_minutes: 15, resets_at: resetSecondsFromNow(600_000) },
        },
        trailingNewline,
      );
      const result = await executeWorker(codexWorker({ ...stub }), 'test prompt', { timeout: 20 });
      assert.equal(result.success, true, `dispatch should succeed: ${result.error ?? ''}`);

      const path = quotaFilePath();
      assert.ok(await waitForFile(path), 'quota-state/codex.json never landed');
      const file = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(file.worker, 'codex');
      assert.equal(file.source, 'stream');
      assert.equal(file.confidence, 'measured');
      assert.equal(file.schemaVersion, 1);
      assert.equal(typeof file.at, 'string');
      const windows = file.windows as Array<{ label: string; minutes: number; usedPct: number; resetsAt: string | null }>;
      assert.equal(windows.length, 3, `expected three windows, got ${JSON.stringify(file.windows)}`);
      assert.deepEqual(windows.map((w) => w.label).sort(), ['codex_min', 'codex_other', 'primary']);
      const byLabel = new Map(windows.map((w) => [w.label, w] as const));
      assert.equal(byLabel.get('codex_min')?.minutes, 15);
      assert.equal(byLabel.get('codex_other')?.minutes, 10080);
      assert.equal(byLabel.get('primary')?.minutes, 300);
      assert.equal(byLabel.get('primary')?.usedPct, 12);
      assert.equal(file.headroom, 0.6, 'headroom tracks the most-used live window');
      // No turn text in the quota file.
      assert.ok(!JSON.stringify(file).includes('test prompt'));
    });
  }

  it('no model_router block: NO quota-state file (zero behavior, zero logging)', async () => {
    await seedConfig(NO_BLOCK_CONFIG);
    const stub = await writeCodexStub('no-block', {
      primary: { used_percent: 12, window_minutes: 300, resets_at: resetSecondsFromNow(3600_000) },
    });
    await executeWorker(codexWorker({ ...stub }), 'test prompt', { timeout: 20 });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(existsSync(quotaFilePath()), false, 'no quota file without a model_router block');
  });

  it('a non-codex worker emitting the same line writes NO codex quota file', async () => {
    await seedConfig(BLOCK_CONFIG);
    const stub = await writeCodexStub('other-worker', {
      primary: { used_percent: 12, window_minutes: 300, resets_at: resetSecondsFromNow(3600_000) },
    });
    await executeWorker(codexWorker({ ...stub, name: 'agy' }), 'test prompt', { timeout: 20 });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(existsSync(quotaFilePath()), false, 'the stream recorder is codex-only');
  });

  it('a codex run with no rate_limits in the stream writes NO quota file', async () => {
    await seedConfig(BLOCK_CONFIG);
    const stub = await writeCodexStub('no-limits', undefined);
    await executeWorker(codexWorker({ ...stub }), 'test prompt', { timeout: 20 });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(existsSync(quotaFilePath()), false, 'no windows observed → no file');
  });
});