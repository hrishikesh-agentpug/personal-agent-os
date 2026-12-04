// Provider quota pollers + the quota-poll job module (routing-policy-as-prose
// WP-RP6, SPEC §2.10 + §4.9). Shapes are bound by
// plans/routing-policy-briefs/reports/RP0b-probe-REPORT.md (z.ai unit map,
// `nextResetTime` = epoch ms, agy field→window mapping) — never guessed here.
//
// Every fixture runs on the fixed clock NOW = 2026-01-07T07:00:00Z passed
// through every seam — never Date.now(). Store IO uses a temp PA_HOME; the
// z.ai/claude credentials live in a temp home dir and are never written.

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  parseZaiQuota,
  parseClaudeOauthUsage,
  parseAgyUsage,
  pollZai,
  pollClaudeOauth,
  pollAgyUsage,
} from '../src/lib/model-router/quota-sources.js';
import { estimateQuota, quotaStateDir, readQuotaStates, writeQuotaState, type QuotaStateFile } from '../src/lib/model-router/quota-headroom.js';
import { runQuotaPoll, quotaPollJob } from '../src/lib/maintenance/jobs/quota-poll.js';
import type { PaConfig, WorkerQuotaConfig } from '../src/types.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();
const NOW_ISO = '2026-01-07T07:00:00.000Z';
const MIN_MS = 60_000;

// Synthetic credential values (§1: synthetic fixtures only). Both are asserted
// ABSENT from every returned file and from every captured log line.
const ZAI_KEY = 'SYNTHETIC_ZAI_KEY_VALUE_0001';
const OAUTH_TOKEN = 'SYNTHETIC_OAUTH_TOKEN_VALUE_0002';

// ── fixtures ────────────────────────────────────────────────────────────────

/** RP0b §1.3 real body (values verbatim; the key never appears in it). */
function zaiBody(limits?: unknown): unknown {
  return {
    code: 200,
    msg: 'Operation successful',
    data: {
      limits: limits ?? [
        { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 28000, currentValue: 914, remaining: 27085, percentage: 3, nextResetTime: 1791120852306 },
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 140000, currentValue: 25585, remaining: 114414, percentage: 18, nextResetTime: 1791635083983 },
      ],
      level: 'max',
    },
    success: true,
  };
}

/** RP0b §2.2 real stdout, redacted of nothing (it carries none). */
const AGY_STDOUT = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t72%\t2026-10-07T06:20:01Z\n' +
    'Gemini Models\tFive Hour Limit Remaining\t93%\t2026-10-04T10:25:25Z\n' +
    'Claude and GPT models\tWeekly Limit Remaining\t95%\t2026-10-11T09:25:27Z\n' +
    'Claude and GPT models\tFive Hour Limit Remaining\t90%\t2026-10-04T14:25:27Z\n',
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Flash, Gemini Pro',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', description: 'it will fully refresh in 2 days, 20 hours.', window: 'weekly', remaining_fraction: 0.7198787927627563, reset_time: '2026-10-07T06:20:01Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', description: 'it will fully refresh in 58 minutes.', window: '5h', remaining_fraction: 0.9291477799415588, reset_time: '2026-10-04T10:25:25Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', description: 'it will fully refresh in 6 days, 23 hours.', window: 'weekly', remaining_fraction: 0.9516956210136414, reset_time: '2026-10-11T09:25:27Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', description: 'it will fully refresh in 4 hours, 58 minutes.', window: '5h', remaining_fraction: 0.9033911824226379, reset_time: '2026-10-04T14:25:27Z' },
          ],
        },
      ],
    },
  },
});

function claudeBody(over: Record<string, unknown> = {}): unknown {
  return {
    five_hour: { utilization: 35, resets_at: '2026-01-07T09:59:59.943648+00:00', limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
    seven_day: { utilization: 70, resets_at: '2026-01-13T07:00:00+00:00' },
    seven_day_opus: null,
    seven_day_sonnet: null,
    ...over,
  };
}

// ── fake fetch / spawn seams ────────────────────────────────────────────────

interface CapturedCall { url: string; init: RequestInit }

function fakeFetch(body: unknown, status = 200): { fetchFn: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchFn = (async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: (init ?? {}) as RequestInit });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

function fakeSpawn(stdout: string, exitCode: number, pid = 4242): typeof import('node:child_process').spawn {
  return ((_cmd: string, _args: string[], _opts: unknown) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    child.pid = pid;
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

/** Capture every console line the call under test produces. */
function captureConsole<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string }> {
  const lines: string[] = [];
  const methods = ['log', 'warn', 'error', 'info', 'debug'] as const;
  const saved: Record<string, unknown> = {};
  for (const m of methods) {
    saved[m] = (console as unknown as Record<string, unknown>)[m];
    (console as unknown as Record<string, unknown>)[m] = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
  }
  return fn()
    .then((value) => ({ value, lines: lines.join('\n') }))
    .finally(() => {
      for (const m of methods) (console as unknown as Record<string, unknown>)[m] = saved[m];
    });
}

let tmpHome = '';
let tmpUserHome = '';

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'rp6-pahome-'));
  tmpUserHome = mkdtempSync(join(tmpdir(), 'rp6-userhome-'));
  process.env.PA_HOME = tmpHome;
});

afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true });
  rmSync(tmpUserHome, { recursive: true, force: true });
  delete process.env.PA_HOME;
});

// ── z.ai parser (RP0b §1.3 unit map, `nextResetTime` = epoch ms) ─────────────

describe('parseZaiQuota', () => {
  it('two limits (unit 3, unit 6) → two windows, minutes 300/10080, headroom from the larger percentage', () => {
    const file = parseZaiQuota(zaiBody(), NOW);
    assert.equal(file.headroom, 0.82);
    assert.equal(file.confidence, 'measured');
    assert.equal(file.source, 'provider-api');
    assert.equal(file.error, undefined);
    assert.deepEqual(file.windows.map((w) => w.minutes), [300, 10_080]);
    assert.deepEqual(file.windows.map((w) => w.label), ['5h', '7d']);
    // RP0b A4: `currentValue`/`usage` is the preferred ratio; `percentage` is the fallback.
    assert.deepEqual(file.windows.map((w) => w.usedPct), [3.3, 18.3]);
    // RP0b §1.3: epoch MILLISECONDS, never divided by 1000.
    assert.deepEqual(file.windows.map((w) => w.resetsAt), ['2026-10-04T13:34:12.306Z', '2026-10-10T12:24:43.983Z']);
  });

  it('a fresh window with NO nextResetTime (live probe 2026-10-06) parses; headroom is numeric from the in-use window', () => {
    const file = parseZaiQuota(zaiBody([
      { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 28000, currentValue: 0, remaining: 28000, percentage: 0 },
      { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 140000, currentValue: 57882, remaining: 82117, percentage: 41, nextResetTime: 1791635083983 },
    ]), NOW);
    assert.equal(file.error, undefined);
    assert.equal(file.confidence, 'measured');
    assert.deepEqual(file.windows.map((w) => w.minutes), [300, 10_080]);
    assert.deepEqual(file.windows.map((w) => w.usedPct), [0, 41.3]);
    assert.deepEqual(file.windows.map((w) => w.resetsAt), [null, '2026-10-10T12:24:43.983Z']);
    assert.equal(file.headroom, 0.59);
  });

  it('a limit missing `currentValue` AND `percentage` still fails closed (bad-body)', () => {
    const file = parseZaiQuota(zaiBody([
      { type: 'CREDIT_LIMIT', unit: 3, usage: 28000 },
      { type: 'CREDIT_LIMIT', unit: 6, usage: 140000, currentValue: 1, percentage: 1, nextResetTime: 1791635083983 },
    ]), NOW);
    assert.equal(file.error, 'bad-body');
    assert.equal(file.headroom, 'unknown');
  });

  it('a PRESENT but non-numeric nextResetTime still fails closed', () => {
    const file = parseZaiQuota(zaiBody([
      { type: 'CREDIT_LIMIT', unit: 3, usage: 28000, currentValue: 0, percentage: 0, nextResetTime: 'soon' },
    ]), NOW);
    assert.equal(file.error, 'bad-body');
  });

  it('falls back to `percentage` when the plan returns percentages alone (RP0b A4)', () => {
    const file = parseZaiQuota(zaiBody([
      { type: 'TOKENS_LIMIT', unit: 3, percentage: 42, nextResetTime: 1791120852306 },
      { type: 'TOKENS_LIMIT', unit: 6, percentage: 9, nextResetTime: 1791635083983 },
    ]), NOW);
    assert.deepEqual(file.windows.map((w) => w.usedPct), [42, 9]);
    assert.equal(file.headroom, 0.58);
  });

  it('sorts by minutes, not by body order — the index is not a stable key', () => {
    const weekly = { type: 'CREDIT_LIMIT', unit: 6, usage: 140000, currentValue: 25585, percentage: 18, nextResetTime: 1791635083983 };
    const fiveHour = { type: 'CREDIT_LIMIT', unit: 3, usage: 28000, currentValue: 914, percentage: 3, nextResetTime: 1791120852306 };
    assert.deepEqual(parseZaiQuota(zaiBody([weekly, fiveHour]), NOW).windows.map((w) => w.minutes), [300, 10_080]);
  });

  it('an unknown `unit: 9` fails the WHOLE file to unknown with unknown-unit', () => {
    const file = parseZaiQuota(zaiBody([
      { type: 'CREDIT_LIMIT', unit: 3, usage: 28000, currentValue: 914, percentage: 3, nextResetTime: 1791120852306 },
      { type: 'CREDIT_LIMIT', unit: 9, usage: 1, currentValue: 1, percentage: 1, nextResetTime: 1791635083983 },
    ]), NOW);
    assert.equal(file.headroom, 'unknown');
    assert.equal(file.confidence, 'unknown');
    assert.equal(file.error, 'unknown-unit');
    assert.deepEqual(file.windows, []);
  });

  it('an unknown `type` (TIME_LIMIT) fails closed with unknown-type', () => {
    const file = parseZaiQuota(zaiBody([
      { type: 'CREDIT_LIMIT', unit: 3, usage: 28000, currentValue: 914, percentage: 3, nextResetTime: 1791120852306 },
      { type: 'TIME_LIMIT', unit: 5, usage: 1, currentValue: 1, percentage: 1, nextResetTime: 1791635083983 },
    ]), NOW);
    assert.equal(file.error, 'unknown-type');
    assert.equal(file.headroom, 'unknown');
    assert.deepEqual(file.windows, []);
  });

  it('a business error body (`success: false`) is unknown, never 0%', () => {
    const file = parseZaiQuota({ code: 400, msg: '当前用户不存在coding plan', success: false }, NOW);
    assert.equal(file.headroom, 'unknown');
    assert.equal(file.confidence, 'unknown');
    assert.equal(file.error, 'no-coding-plan');
    assert.deepEqual(file.windows, []);
  });

  it('in-body code 401 at HTTP 200 reads as no-credential (RP0b A1)', () => {
    const file = parseZaiQuota({ code: 401, msg: 'token expired or incorrect', success: false }, NOW);
    assert.equal(file.error, 'no-credential');
    assert.equal(file.headroom, 'unknown');
  });

  it('`success: true` with no `data.limits` is no-quota-fields', () => {
    assert.equal(parseZaiQuota({ code: 200, success: true, data: { level: 'max' } }, NOW).error, 'no-quota-fields');
    assert.equal(parseZaiQuota({ code: 200, success: true }, NOW).error, 'no-quota-fields');
  });

  it('a non-object body is bad-body', () => {
    assert.equal(parseZaiQuota(null, NOW).error, 'bad-body');
    assert.equal(parseZaiQuota('nope', NOW).error, 'bad-body');
  });
});

// ── z.ai poller (RP0b §1.2 header form) ─────────────────────────────────────

describe('pollZai', () => {
  const q: WorkerQuotaConfig = { source: 'zai', poll_every_minutes: 15 };

  it('sends exactly the RP0b header form and never leaks the key into the file or a log line', async () => {
    const { fetchFn, calls } = fakeFetch(zaiBody());
    const { value, lines } = await captureConsole(() =>
      pollZai('wa', q, { fetchFn, env: { ZHIPU_API_KEY: ZAI_KEY }, readSecretsFn: async () => ({}), nowFn: () => NOW }),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.z.ai/api/monitor/usage/quota/limit');
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers['Authorization'], `Bearer ${ZAI_KEY}`);
    assert.equal(headers['Accept-Language'], 'en-US,en');
    assert.equal(headers['Accept'], 'application/json');
    assert.equal(value.worker, 'wa');
    assert.equal(value.at, NOW_ISO);
    assert.equal(value.headroom, 0.82);
    assert.equal(JSON.stringify(value).includes(ZAI_KEY), false);
    assert.equal(lines.includes(ZAI_KEY), false);
  });

  it('reads the key from secrets.env when the env var is absent', async () => {
    const { fetchFn, calls } = fakeFetch(zaiBody());
    await pollZai('wa', q, { fetchFn, env: {}, readSecretsFn: async () => ({ ZHIPU_API_KEY: ZAI_KEY }), nowFn: () => NOW });
    assert.equal((calls[0].init.headers as Record<string, string>)['Authorization'], `Bearer ${ZAI_KEY}`);
  });

  it('honours a custom credential_env name', async () => {
    const { fetchFn, calls } = fakeFetch(zaiBody());
    await pollZai('wa', { ...q, credential_env: 'OTHER_ZAI_KEY' }, { fetchFn, env: { OTHER_ZAI_KEY: ZAI_KEY }, readSecretsFn: async () => ({}), nowFn: () => NOW });
    assert.equal((calls[0].init.headers as Record<string, string>)['Authorization'], `Bearer ${ZAI_KEY}`);
  });

  it('an absent credential is no-credential and never reaches the network', async () => {
    const { fetchFn, calls } = fakeFetch(zaiBody());
    const file = await pollZai('wa', q, { fetchFn, env: {}, readSecretsFn: async () => ({}), nowFn: () => NOW });
    assert.equal(file.error, 'no-credential');
    assert.equal(file.headroom, 'unknown');
    assert.equal(calls.length, 0);
  });

  it('a non-2xx status is http-<status>', async () => {
    const { fetchFn } = fakeFetch('{}', 503);
    const file = await pollZai('wa', q, { fetchFn, env: { ZHIPU_API_KEY: ZAI_KEY }, readSecretsFn: async () => ({}), nowFn: () => NOW });
    assert.equal(file.error, 'http-503');
    assert.equal(file.headroom, 'unknown');
  });

  it('a non-JSON 200 body is bad-body', async () => {
    const { fetchFn } = fakeFetch('<html>nope</html>');
    const file = await pollZai('wa', q, { fetchFn, env: { ZHIPU_API_KEY: ZAI_KEY }, readSecretsFn: async () => ({}), nowFn: () => NOW });
    assert.equal(file.error, 'bad-body');
  });
});

// ── Claude oauth usage parser ───────────────────────────────────────────────

describe('parseClaudeOauthUsage', () => {
  it('five_hour 35, seven_day 70, seven_day_opus null → two windows, headroom 0.3', () => {
    const file = parseClaudeOauthUsage(claudeBody(), NOW);
    assert.equal(file.headroom, 0.3);
    assert.equal(file.confidence, 'measured');
    assert.equal(file.source, 'provider-api');
    assert.equal(file.error, undefined);
    assert.deepEqual(file.windows.map((w) => w.label), ['five_hour', 'seven_day']);
    assert.deepEqual(file.windows.map((w) => w.minutes), [300, 10_080]);
    assert.deepEqual(file.windows.map((w) => w.usedPct), [35, 70]);
    // `resets_at` carries an explicit offset (+00:00) — parsed offset-aware.
    assert.equal(file.windows[0].resetsAt, '2026-01-07T09:59:59.943Z');
  });

  it('ignores unknown A/B codename windows instead of failing closed', () => {
    const file = parseClaudeOauthUsage(claudeBody({ seven_day_cowork: { utilization: 99, resets_at: '2026-01-08T00:00:00Z' } }), NOW);
    assert.equal(file.error, undefined);
    assert.deepEqual(file.windows.map((w) => w.label), ['five_hour', 'seven_day']);
  });

  it('a non-numeric utilization fails closed with bad-body', () => {
    const file = parseClaudeOauthUsage(claudeBody({ five_hour: { utilization: 'x', resets_at: '2026-01-07T09:59:59Z' } }), NOW);
    assert.equal(file.error, 'bad-body');
    assert.equal(file.headroom, 'unknown');
    assert.deepEqual(file.windows, []);
  });

  it('a body with every known window null is no-quota-fields', () => {
    assert.equal(parseClaudeOauthUsage({ five_hour: null, seven_day: null, seven_day_opus: null }, NOW).error, 'no-quota-fields');
  });
});

// ── Claude oauth poller ──────────────────────────────────────────────────────

describe('pollClaudeOauth', () => {
  const q: WorkerQuotaConfig = { source: 'claude-oauth', poll_every_minutes: 15 };

  function credentialsHome(): { tokenPath: string; token: string } {
    const dir = join(tmpUserHome, '.claude');
    mkdirSync(dir, { recursive: true });
    const tokenPath = join(dir, '.credentials.json');
    writeFileSync(tokenPath, JSON.stringify({ claudeAiOauth: { accessToken: OAUTH_TOKEN, scopes: ['user:inference'], expiresAt: 1799999999999 } }));
    return { tokenPath, token: OAUTH_TOKEN };
  }

  const deps = (fetchFn: typeof fetch) => ({
    fetchFn,
    env: {},
    readFileFn: async (p: string) => readFileSync(p, 'utf8') as unknown as string,
    homeDir: () => tmpUserHome,
    versionFn: async () => '2.1.287',
    nowFn: () => NOW,
  });

  it('reads the token from a temp .credentials.json under an injected home dir and NEVER writes it', async () => {
    credentialsHome();
    const { tokenPath } = { tokenPath: join(tmpUserHome, '.claude', '.credentials.json') };
    const before = readFileSync(tokenPath, 'utf8');
    const mtimeBefore = statSync(tokenPath).mtimeMs;
    const { fetchFn, calls } = fakeFetch(claudeBody());
    const { value, lines } = await captureConsole(() => pollClaudeOauth('wa', q, 'claude --version', deps(fetchFn)));
    assert.equal((calls[0].init.headers as Record<string, string>)['Authorization'], `Bearer ${OAUTH_TOKEN}`);
    assert.equal((calls[0].init.headers as Record<string, string>)['User-Agent'], 'claude-code/2.1.287');
    assert.equal((calls[0].init.headers as Record<string, string>)['anthropic-beta'], 'oauth-2025-04-20');
    assert.equal(calls[0].url, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(value.headroom, 0.3);
    assert.equal(value.worker, 'wa');
    assert.equal(readFileSync(tokenPath, 'utf8'), before);
    assert.equal(statSync(tokenPath).mtimeMs, mtimeBefore);
    assert.equal(JSON.stringify(value).includes(OAUTH_TOKEN), false);
    assert.equal(lines.includes(OAUTH_TOKEN), false);
  });

  it('CLAUDE_CODE_OAUTH_TOKEN in the env beats the credentials file', async () => {
    credentialsHome();
    const { fetchFn, calls } = fakeFetch(claudeBody());
    await pollClaudeOauth('wa', q, 'claude --version', { ...deps(fetchFn), env: { CLAUDE_CODE_OAUTH_TOKEN: OAUTH_TOKEN } });
    assert.equal((calls[0].init.headers as Record<string, string>)['Authorization'], `Bearer ${OAUTH_TOKEN}`);
  });

  it('an empty accessToken is no-credential, not a sent empty bearer', async () => {
    mkdirSync(join(tmpUserHome, '.claude'), { recursive: true });
    writeFileSync(join(tmpUserHome, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: '' } }));
    const { fetchFn, calls } = fakeFetch(claudeBody());
    const file = await pollClaudeOauth('wa', q, 'claude --version', deps(fetchFn));
    assert.equal(file.error, 'no-credential');
    assert.equal(calls.length, 0);
  });

  it('429 → http-429', async () => {
    credentialsHome();
    const { fetchFn } = fakeFetch('{}', 429);
    const file = await pollClaudeOauth('wa', q, 'claude --version', deps(fetchFn));
    assert.equal(file.error, 'http-429');
    assert.equal(file.headroom, 'unknown');
  });

  it('versionFn → undefined is no-version', async () => {
    credentialsHome();
    const { fetchFn, calls } = fakeFetch(claudeBody());
    const file = await pollClaudeOauth('wa', q, 'claude --version', { ...deps(fetchFn), versionFn: async () => undefined });
    assert.equal(file.error, 'no-version');
    assert.equal(file.headroom, 'unknown');
    assert.equal(calls.length, 0);
  });
});

// ── agy /usage parser (RP0b §2.3 mapping table) ──────────────────────────────

describe('parseAgyUsage', () => {
  it('maps the RP0b sample to FOUR windows, remaining_fraction inverted to usedPct', () => {
    const file = parseAgyUsage(AGY_STDOUT, NOW);
    assert.equal(file.error, undefined);
    // Merged-worker semantics (2026-10-26): an unfiltered parse stamps pools,
    // so headroom is the BEST pool's remaining share — gemini max 28.0% used,
    // 3p max 9.7% used → 1 − 0.097. The old max-over-all (0.72) benched a
    // worker whose claude/gpt pool still had room.
    assert.equal(file.headroom, 0.9);
    assert.equal(file.confidence, 'measured');
    assert.deepEqual(file.windows.map((w) => w.minutes), [10_080, 300, 10_080, 300]);
    assert.deepEqual(file.windows.map((w) => w.label), [
      'Gemini Models/weekly',
      'Gemini Models/5h',
      'Claude and GPT models/weekly',
      'Claude and GPT models/5h',
    ]);
    // remaining_fraction is REMAINING: 0.7198… → 28.0% USED, never 72.
    assert.deepEqual(file.windows.map((w) => w.usedPct), [28.0, 7.1, 4.8, 9.7]);
    assert.equal(file.windows[0].resetsAt, '2026-10-07T06:20:01.000Z');
  });

  it('non-JSON stdout is bad-body (a typo\'d --output-format degrades to prose at exit 0)', () => {
    assert.equal(parseAgyUsage('Gemini Models\tWeekly Limit Remaining\t72%', NOW).error, 'bad-body');
  });

  it('empty stdout is spawn-failed — the CLI produced no answer (RP0b T4)', () => {
    assert.equal(parseAgyUsage('', NOW).error, 'spawn-failed');
    assert.equal(parseAgyUsage('   \n', NOW).error, 'spawn-failed');
  });

  it('a missing `command` key means the slash command was not honoured → bad-body (RP0b T1)', () => {
    const paidTurn = JSON.stringify({
      conversation_id: '22828249-2bda-47f4-8249-f3bed0be2971',
      status: 'SUCCESS',
      response: "The path `D:/Program Files/Git/usage` doesn't exist on your system.",
      duration_seconds: 57.0096734,
      num_turns: 1,
      usage: { input_tokens: 27241, output_tokens: 1343, thinking_tokens: 0, cache_read_tokens: 142316, total_tokens: 28584 },
    });
    const file = parseAgyUsage(paidTurn, NOW);
    assert.equal(file.error, 'bad-body');
    assert.deepEqual(file.windows, []);
  });

  it('another slash command in the same envelope is bad-body', () => {
    const other = JSON.parse(AGY_STDOUT) as Record<string, unknown>;
    (other.command as Record<string, unknown>).name = 'quota';
    assert.equal(parseAgyUsage(JSON.stringify(other), NOW).error, 'bad-body');
  });

  it('an unrecognized bucket `window` fails the whole file with unknown-type (RP0b T3)', () => {
    const monthly = JSON.parse(AGY_STDOUT) as { command: { data: { groups: Array<{ buckets: Array<Record<string, unknown>> }> } } };
    monthly.command.data.groups[0].buckets[0].window = 'monthly';
    const file = parseAgyUsage(JSON.stringify(monthly), NOW);
    assert.equal(file.error, 'unknown-type');
    assert.equal(file.headroom, 'unknown');
    assert.deepEqual(file.windows, []);
  });

  it('an inherited Object.prototype key is NOT a window — the map is probed with hasOwn, never `in`', () => {
    for (const inherited of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      const hostile = JSON.parse(AGY_STDOUT) as { command: { data: { groups: Array<{ buckets: Array<Record<string, unknown>> }> } } };
      hostile.command.data.groups[0].buckets[0].window = inherited;
      const file = parseAgyUsage(JSON.stringify(hostile), NOW);
      assert.equal(file.error, 'unknown-type', `window: ${inherited}`);
      assert.equal(file.headroom, 'unknown', `window: ${inherited}`);
      assert.deepEqual(file.windows, [], `window: ${inherited}`);
    }
  });

  it('a non-SUCCESS status is spawn-failed', () => {
    const bad = JSON.parse(AGY_STDOUT) as Record<string, unknown>;
    bad.status = 'ERROR';
    assert.equal(parseAgyUsage(JSON.stringify(bad), NOW).error, 'spawn-failed');
  });

  it('no groups at all is no-quota-fields', () => {
    assert.equal(parseAgyUsage(JSON.stringify({ status: 'SUCCESS', conversation_id: '', num_turns: 0, command: { name: 'usage', data: { groups: [] } } }), NOW).error, 'no-quota-fields');
  });
});

// ── agy /usage parser with pool selector (AGY-POOL-SPLIT) ──────────────────────

/** Live four-window body per build spec: Gemini weekly 41% used, Gemini 5h 0.2%, 3p weekly 100%, 3p 5h 0% */
const AGY_STDOUT_POOLS = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Flash, Gemini Pro',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', description: '', window: 'weekly', remaining_fraction: 0.59, reset_time: '2026-10-07T06:20:01Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', description: '', window: '5h', remaining_fraction: 0.998, reset_time: '2026-10-04T10:25:25Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', description: '', window: 'weekly', remaining_fraction: 0.0, reset_time: '2026-10-11T09:25:27Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', description: '', window: '5h', remaining_fraction: 1.0, reset_time: '2026-10-04T14:25:27Z' },
          ],
        },
      ],
    },
  },
});

describe('parseAgyUsage with pool selector', () => {
  it('pool: gemini keeps only gemini-* buckets → headroom 0.59, two windows', () => {
    const file = parseAgyUsage(AGY_STDOUT_POOLS, NOW, 'gemini');
    assert.equal(file.error, undefined);
    assert.equal(file.confidence, 'measured');
    assert.equal(file.headroom, 0.59);
    assert.equal(file.windows.length, 2);
    assert.deepEqual(file.windows.map((w) => w.label), ['Gemini Models/weekly', 'Gemini Models/5h']);
    assert.deepEqual(file.windows.map((w) => w.usedPct), [41.0, 0.2]);
  });

  it('pool: 3p keeps only 3p-* buckets → headroom 0, two windows', () => {
    const file = parseAgyUsage(AGY_STDOUT_POOLS, NOW, '3p');
    assert.equal(file.error, undefined);
    assert.equal(file.confidence, 'measured');
    assert.equal(file.headroom, 0);
    assert.equal(file.windows.length, 2);
    assert.deepEqual(file.windows.map((w) => w.label), ['Claude and GPT models/weekly', 'Claude and GPT models/5h']);
    assert.deepEqual(file.windows.map((w) => w.usedPct), [100.0, 0.0]);
  });

  it('absent pool keeps all four windows and stamps each window pool → headroom is the best pool', () => {
    const file = parseAgyUsage(AGY_STDOUT_POOLS, NOW);
    assert.equal(file.error, undefined);
    assert.equal(file.confidence, 'measured');
    // gemini weekly 41% used, 3p weekly 100% used → the worker still has 59%.
    assert.equal(file.headroom, 0.59);
    assert.equal(file.windows.length, 4);
    assert.deepEqual(file.windows.map((w) => w.pool), ['gemini', 'gemini', '3p', '3p']);
  });

  it('an unrecognized bucket prefix stays unstamped, so single-pool max semantics hold', () => {
    const body = JSON.parse(AGY_STDOUT_POOLS) as { command: { data: { groups: Array<{ buckets: Array<Record<string, unknown>> }> } } };
    body.command.data.groups[1].buckets = [
      { id: 'legacy-weekly', name: 'Weekly Limit Remaining', description: '', window: 'weekly', remaining_fraction: 0.0, reset_time: '2026-10-11T09:25:27Z' },
    ];
    const file = parseAgyUsage(JSON.stringify(body), NOW);
    assert.equal(file.error, undefined);
    assert.deepEqual(file.windows.map((w) => w.pool), ['gemini', 'gemini', undefined]);
    // One unstamped live window → plain max over all: 3p weekly is 100% used.
    assert.equal(file.headroom, 0);
  });

  it('a filtered parse stamps every surviving window with the filter pool', () => {
    const gem = parseAgyUsage(AGY_STDOUT_POOLS, NOW, 'gemini');
    const tp = parseAgyUsage(AGY_STDOUT_POOLS, NOW, '3p');
    assert.deepEqual(gem.windows.map((w) => w.pool), ['gemini', 'gemini']);
    assert.deepEqual(tp.windows.map((w) => w.pool), ['3p', '3p']);
  });

  it('pool set but no matching bucket → fail-closed with no-quota-fields', () => {
    // Modify to have no gemini buckets
    const noGemini = JSON.parse(AGY_STDOUT_POOLS) as { command: { data: { groups: Array<{ name?: string; description?: string; buckets: Array<Record<string, unknown>> }> } } };
    noGemini.command.data.groups = [{
      name: 'Claude and GPT models',
      description: '',
      buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', description: '', window: 'weekly', remaining_fraction: 0.0, reset_time: '2026-10-11T09:25:27Z' },
      ],
    }];
    const result = parseAgyUsage(JSON.stringify(noGemini), NOW, 'gemini');
    assert.equal(result.error, 'no-quota-fields');
    assert.equal(result.headroom, 'unknown');
    assert.deepEqual(result.windows, []);
  });
});

describe('pollAgyUsage', () => {
  const q: WorkerQuotaConfig = { source: 'agy-usage', poll_every_minutes: 30 };

  it('spawns the pinned command shape and maps the answer', async () => {
    const seen: Array<{ cmd: string; args: string[]; windowsHide: unknown; shell: unknown }> = [];
    const spawnFn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
      seen.push({ cmd, args, windowsHide: opts.windowsHide, shell: opts.shell });
      return fakeSpawn(AGY_STDOUT, 0)('agy', args, opts);
    }) as unknown as typeof import('node:child_process').spawn;
    const file = await pollAgyUsage('wa', q, { spawnFn, nowFn: () => NOW });
    assert.deepEqual(seen[0].args, ['-p', '/usage', '--output-format', 'json']);
    assert.equal(seen[0].windowsHide, true);
    assert.equal(seen[0].shell, false);
    assert.equal(file.worker, 'wa');
    assert.equal(file.at, NOW_ISO);
    assert.equal(file.headroom, 0.9); // best pool: 3p max 9.7% used
    assert.equal(file.windows.length, 4);
  });

  it('threads `quota.pool` from the worker config into the parser (gemini / 3p / absent)', async () => {
    const spawnFn = fakeSpawn(AGY_STDOUT_POOLS, 0);
    const gem = await pollAgyUsage('agy', { ...q, pool: 'gemini' }, { spawnFn, nowFn: () => NOW });
    const tp = await pollAgyUsage('ctrl', { ...q, pool: '3p' }, { spawnFn, nowFn: () => NOW });
    const all = await pollAgyUsage('agyx', q, { spawnFn, nowFn: () => NOW });
    assert.deepEqual([gem.worker, gem.headroom, gem.windows.length], ['agy', 0.59, 2]);
    assert.deepEqual([tp.worker, tp.headroom, tp.windows.length], ['ctrl', 0, 2]);
    assert.deepEqual([all.worker, all.headroom, all.windows.length], ['agyx', 0.59, 4]);
  });

  it('a configured `command` overrides the default', async () => {
    const seen: string[][] = [];
    const spawnFn = ((_cmd: string, args: string[], opts: Record<string, unknown>) => {
      seen.push(args);
      return fakeSpawn(AGY_STDOUT, 0)('agy', args, opts);
    }) as unknown as typeof import('node:child_process').spawn;
    await pollAgyUsage('wa', { ...q, command: ['agy', '-p', '/credits', '--output-format', 'json'] }, { spawnFn, nowFn: () => NOW });
    assert.deepEqual(seen[0], ['-p', '/credits', '--output-format', 'json']);
  });

  it('waits at least 60 s for agy boot before declaring a timeout', async () => {
    // pid is left undefined so the timeout path never signals a real process.
    const hung = (() => {
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      child.stdout = new Readable({ read() { /* never closes */ } });
      child.stderr = new Readable({ read() { /* never closes */ } });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const box: { file?: QuotaStateFile } = {};
      const p = pollAgyUsage('wa', q, { spawnFn: hung, nowFn: () => NOW }).then((f) => { box.file = f; });
      mock.timers.tick(60_000);
      await new Promise((r) => setImmediate(r));
      assert.equal(box.file, undefined, 'agy poll must still be waiting at 60 s');
      mock.timers.tick(60_000);
      await p;
      assert.equal((box as { file?: QuotaStateFile }).file?.error, 'timeout');
    } finally {
      mock.timers.reset();
    }
  });

  it('a non-zero exit is spawn-failed', async () => {
    const file = await pollAgyUsage('wa', q, { spawnFn: fakeSpawn('', 2), nowFn: () => NOW });
    assert.equal(file.error, 'spawn-failed');
    assert.equal(file.headroom, 'unknown');
    assert.deepEqual(file.windows, []);
  });
});

// ── the quota-poll job module ───────────────────────────────────────────────

describe('runQuotaPoll', () => {
  const zaiQ: WorkerQuotaConfig = { source: 'zai', poll_every_minutes: 15 };
  const claudeQ: WorkerQuotaConfig = { source: 'claude-oauth', poll_every_minutes: 15 };
  const estimateQ: WorkerQuotaConfig = {
    source: 'estimate',
    poll_every_minutes: 60,
    plan: [{ window: '7d', limit: 10, unit: 'dispatches', reset: 'rolling' }],
  };

  function config(workers: PaConfig['workers']): PaConfig {
    return { workers, bg_tasks: { alert_seconds: 0, alert_repeat_seconds: 0 } } as unknown as PaConfig;
  }

  function worker(name: string, quota: WorkerQuotaConfig, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { name, command: name, args: [], check: `${name} --version`, rate_limit_patterns: [], priority: 1, quota, ...extra };
  }

  const stubFile = (workerName: string, atMs: number): QuotaStateFile => ({
    schemaVersion: 1,
    worker: workerName,
    at: new Date(atMs).toISOString(),
    source: 'provider-api',
    windows: [],
    headroom: 'unknown',
    confidence: 'unknown',
  });

  it('3-worker config (zai due, claude NOT due, estimate due) writes exactly two files', async () => {
    await writeQuotaState(stubFile('wb', NOW)); // claude polled at NOW → not due at poll_every_minutes 15
    const polled: string[] = [];
    const telemetrySince: number[] = [];
    const result = await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([
          worker('wa', zaiQ),
          worker('wb', claudeQ),
          worker('wc', estimateQ),
        ] as unknown as PaConfig['workers']),
        pollZaiFn: async (w) => {
          polled.push(w);
          return { schemaVersion: 1, worker: w, at: NOW_ISO, source: 'provider-api', windows: [], headroom: 0.5, confidence: 'measured' };
        },
        pollClaudeOauthFn: async (w) => {
          polled.push(w);
          return { schemaVersion: 1, worker: w, at: NOW_ISO, source: 'provider-api', windows: [], headroom: 0.5, confidence: 'measured' };
        },
        pollAgyUsageFn: async (w) => {
          polled.push(w);
          return { schemaVersion: 1, worker: w, at: NOW_ISO, source: 'provider-api', windows: [], headroom: 0.5, confidence: 'measured' };
        },
        readTelemetryLinesFn: async (sinceMs: number) => {
          telemetrySince.push(sinceMs);
          return [];
        },
        estimateQuotaFn: (w, plan, lines, nowMs) => {
          polled.push(w);
          return estimateQuota(w, plan, lines, nowMs);
        },
      },
    );
    assert.equal(result.touched, 2);
    assert.deepEqual(polled, ['wa', 'wc']);
    const written = readdirSync(quotaStateDir()).filter((f) => f.endsWith('.json')).sort();
    assert.deepEqual(written, ['wa.json', 'wb.json', 'wc.json']);
    const states = await readQuotaStates();
    assert.equal(states.wa.headroom, 0.5);
    assert.equal(states.wc.source, 'estimate');
    // wb's file is untouched (still the not-due stub).
    assert.equal(states.wb.at, NOW_ISO);
    assert.deepEqual(result.detail, { polled: { wa: 'zai', wc: 'estimate' }, errors: {}, retired: 0 });
    // estimate reads telemetry back to the LARGEST plan window (7d).
    assert.deepEqual(telemetrySince, [NOW - 7 * 24 * 60 * MIN_MS]);
  });

  it('records an error per worker without aborting the pass, and skips disabled/unsourced workers', async () => {
    const result = await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([
          worker('wa', zaiQ),
          worker('wb', { ...zaiQ, enabled: false }),
          worker('wc', { source: 'none' }),
          worker('wd', { source: 'codex-stream' }),
          worker('we', { source: 'codex-app-server' }),
        ] as unknown as PaConfig['workers']),
        pollZaiFn: async (w) => {
          if (w === 'wa') {
            return { schemaVersion: 1, worker: w, at: NOW_ISO, source: 'provider-api', windows: [], headroom: 'unknown', confidence: 'unknown', error: 'no-credential' };
          }
          throw new Error('unreachable');
        },
        pollClaudeOauthFn: async (w) => {
          throw new Error(`unexpected ${w}`);
        },
        pollAgyUsageFn: async (w) => {
          throw new Error(`unexpected ${w}`);
        },
      },
    );
    // wa (error) + we (codex-app-server not-implemented) written; wb/wc/wd skipped.
    assert.equal(result.touched, 2);
    assert.deepEqual(result.detail, { polled: { wa: 'zai', we: 'codex-app-server' }, errors: { wa: 'no-credential', we: 'not-implemented' }, retired: 0 });
    const states = await readQuotaStates();
    assert.equal(states.we.error, 'not-implemented');
    assert.equal(states.we.headroom, 'unknown');
    assert.equal(states.wb, undefined);
    assert.equal(states.wc, undefined);
    assert.equal(states.wd, undefined);
  });

  // Durability (agy incident 2026-10-26): a failed poll must never blank the
  // last good measurement — an error file lands only on nothing or on another
  // error file.
  const goodFile = (workerName: string, atMs: number): QuotaStateFile => ({
    schemaVersion: 1,
    worker: workerName,
    at: new Date(atMs).toISOString(),
    source: 'provider-api',
    windows: [{ minutes: 300, label: '5h', usedPct: 18, resetsAt: null }],
    headroom: 0.82,
    confidence: 'measured',
  });
  const errFile = (workerName: string, error: string, atMs: number = NOW): QuotaStateFile => ({
    schemaVersion: 1,
    worker: workerName,
    at: new Date(atMs).toISOString(),
    source: 'provider-api',
    windows: [],
    headroom: 'unknown',
    confidence: 'unknown',
    error,
  });
  async function pollWithError(error: string, extra: Record<string, unknown> = {}) {
    return runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([worker('wa', zaiQ)] as unknown as PaConfig['workers']),
        pollZaiFn: async (w) => errFile(w, error),
        pollClaudeOauthFn: async (w) => {
          throw new Error(`unexpected ${w}`);
        },
        pollAgyUsageFn: async (w) => {
          throw new Error(`unexpected ${w}`);
        },
        ...extra,
      },
    );
  }

  it('a failed poll NEVER overwrites a last-good file: the write is skipped and marked kept-last-good', async () => {
    const lastGoodAt = NOW - 16 * MIN_MS; // stale → due
    await writeQuotaState(goodFile('wa', lastGoodAt));
    const result = await pollWithError('timeout');
    assert.deepEqual(result.detail, { polled: { wa: 'zai-kept-last-good' }, errors: { wa: 'timeout' }, retired: 0 });
    const states = await readQuotaStates();
    // The last-good file is on disk untouched: same at, windows intact, no error.
    assert.equal(states.wa.at, new Date(lastGoodAt).toISOString());
    assert.equal(states.wa.windows.length, 1);
    assert.equal(states.wa.headroom, 0.82);
    assert.equal(states.wa.error, undefined);
  });

  it('an error file IS written when there is no previous file (first observation)', async () => {
    const result = await pollWithError('no-credential');
    assert.deepEqual(result.detail, { polled: { wa: 'zai' }, errors: { wa: 'no-credential' }, retired: 0 });
    const states = await readQuotaStates();
    assert.equal(states.wa.error, 'no-credential');
    assert.deepEqual(states.wa.windows, []);
  });

  it('an error file overwrites a previous ERROR file (the previous state carries no good data)', async () => {
    await writeQuotaState(errFile('wa', 'timeout', NOW - 16 * MIN_MS)); // stale → due
    const result = await pollWithError('spawn-failed');
    assert.deepEqual(result.detail, { polled: { wa: 'zai' }, errors: { wa: 'spawn-failed' }, retired: 0 });
    const states = await readQuotaStates();
    assert.equal(states.wa.error, 'spawn-failed');
  });

  it('an error file overwrites a previous file with NO windows (nothing good to protect)', async () => {
    await writeQuotaState(stubFile('wa', NOW - 16 * MIN_MS)); // windows: [], no error
    const result = await pollWithError('timeout');
    assert.deepEqual(result.detail, { polled: { wa: 'zai' }, errors: { wa: 'timeout' }, retired: 0 });
    const states = await readQuotaStates();
    assert.equal(states.wa.error, 'timeout');
  });

  it('D2 consult: the kept-last-good arm never consults; the real-write arm does and detail.retired counts its retirements', async () => {
    const consultCalls: string[] = [];
    const consult = async (w: string) => {
      consultCalls.push(w);
      return { retired: w === 'wa' ? ['wa'] : [], kept: [] };
    };

    // kept-last-good: the write is skipped → NO consult.
    await writeQuotaState(goodFile('wa', NOW - 16 * MIN_MS));
    const kept = await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([worker('wa', zaiQ)] as unknown as PaConfig['workers']),
        pollZaiFn: async (w) => errFile(w, 'timeout'),
        consultMeasuredFn: consult,
      },
    );
    assert.deepEqual(consultCalls, [], 'a skipped write never consults');
    assert.equal((kept.detail as { retired: number }).retired, 0);

    // real write: the fresh measurement lands → consult fires; retirements count.
    const res = await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([worker('wa', zaiQ)] as unknown as PaConfig['workers']),
        pollZaiFn: async (w) => ({
          schemaVersion: 1 as const,
          worker: w,
          at: NOW_ISO,
          source: 'provider-api' as const,
          windows: [{ minutes: 300, label: '5h', usedPct: 50, resetsAt: null }],
          headroom: 0.5,
          confidence: 'measured' as const,
        }),
        consultMeasuredFn: consult,
      },
    );
    assert.deepEqual(consultCalls, ['wa']);
    assert.equal((res.detail as { retired: number }).retired, 1, 'the consult retirement count is additive in detail');
  });

  it('D2 consult: a throwing consult never fails the poll (retired counts 0)', async () => {
    const res = await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([worker('wa', zaiQ)] as unknown as PaConfig['workers']),
        pollZaiFn: async (w) => ({
          schemaVersion: 1 as const,
          worker: w,
          at: NOW_ISO,
          source: 'provider-api' as const,
          windows: [],
          headroom: 0.5,
          confidence: 'measured' as const,
        }),
        consultMeasuredFn: async () => {
          throw new Error('consult exploded');
        },
      },
    );
    assert.equal(res.touched, 1, 'the poll itself still touched');
    assert.equal((res.detail as { retired: number }).retired, 0);
  });

  it('a due poll re-polls once a stale file ages past poll_every_minutes', async () => {
    await writeQuotaState(stubFile('wa', NOW - 16 * MIN_MS));
    const polled: string[] = [];
    await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([worker('wa', zaiQ)] as unknown as PaConfig['workers']),
        pollZaiFn: async (w) => {
          polled.push(w);
          return { schemaVersion: 1, worker: w, at: NOW_ISO, source: 'provider-api', windows: [], headroom: 0.9, confidence: 'measured' };
        },
        pollClaudeOauthFn: async (w) => {
          throw new Error(`unexpected ${w}`);
        },
        pollAgyUsageFn: async (w) => {
          throw new Error(`unexpected ${w}`);
        },
      },
    );
    assert.deepEqual(polled, ['wa']);
  });

  it('clamps claude-oauth up to 15 minutes even when the config asks for 5', async () => {
    await writeQuotaState(stubFile('wa', NOW - 10 * MIN_MS));
    const polled: string[] = [];
    const result = await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([worker('wa', { ...claudeQ, poll_every_minutes: 5 })] as unknown as PaConfig['workers']),
        pollZaiFn: async (w) => {
          throw new Error(`unexpected ${w}`);
        },
        pollClaudeOauthFn: async (w) => {
          polled.push(w);
          return { schemaVersion: 1, worker: w, at: NOW_ISO, source: 'provider-api', windows: [], headroom: 0.9, confidence: 'measured' };
        },
        pollAgyUsageFn: async (w) => {
          throw new Error(`unexpected ${w}`);
        },
      },
    );
    assert.deepEqual(polled, []);
    assert.equal(result.touched, 0);
  });

  it('agy (pool: gemini) and ctrl (pool: 3p) share one /usage body but each writes its OWN file from its OWN pool', async () => {
    const spawnFn = fakeSpawn(AGY_STDOUT_POOLS, 0);
    const result = await runQuotaPoll(
      { now: NOW, everyMs: 5 * MIN_MS },
      {
        loadConfigFn: async () => config([
          worker('agy', { source: 'agy-usage', poll_every_minutes: 30, pool: 'gemini' }),
          worker('ctrl', { source: 'agy-usage', poll_every_minutes: 30, pool: '3p' }),
          worker('agyx', { source: 'agy-usage', poll_every_minutes: 30 }),
        ] as unknown as PaConfig['workers']),
        pollAgyUsageFn: (w, q) => pollAgyUsage(w, q, { spawnFn, nowFn: () => NOW }),
      },
    );
    assert.equal(result.touched, 3);
    assert.deepEqual(readdirSync(quotaStateDir()).filter((f) => f.endsWith('.json')).sort(), ['agy.json', 'agyx.json', 'ctrl.json']);
    const states = await readQuotaStates();
    assert.equal(states.agy.headroom, 0.59);
    assert.equal(states.agy.windows.length, 2);
    assert.equal(states.ctrl.headroom, 0);
    assert.equal(states.ctrl.windows.length, 2);
    // No `pool` = merged-worker semantics: four windows, pool-stamped, headroom
    // from the best pool (gemini 41% used → 0.59), never the dead 3p pool.
    assert.equal(states.agyx.headroom, 0.59);
    assert.equal(states.agyx.windows.length, 4);
  });

  it('an unreadable config is a zero-touch pass, never a throw', async () => {
    const result = await runQuotaPoll({ now: NOW, everyMs: 5 * MIN_MS }, {
      loadConfigFn: async () => {
        throw new Error('config unreadable');
      },
    });
    assert.equal(result.touched, 0);
  });
});

describe('quotaPollJob', () => {
  it('is the §2.14 row: pa host, 5 min, non-destructive, no retention targets', () => {
    assert.equal(quotaPollJob.name, 'quota-poll');
    assert.equal(quotaPollJob.host, 'pa');
    assert.equal(quotaPollJob.everyMs, 5 * MIN_MS);
    assert.equal(quotaPollJob.destructive, false);
    assert.equal(quotaPollJob.shedWhenDegraded, true);
    assert.deepEqual(quotaPollJob.targets, []);
    assert.equal(typeof quotaPollJob.run, 'function');
  });
});