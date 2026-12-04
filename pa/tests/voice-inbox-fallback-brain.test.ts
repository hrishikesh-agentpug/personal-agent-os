import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  handleReceived,
  readFallbackAppConfig,
  fallbackTypedRouteContext,
  type StuckTaskRow,
} from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import type { RunScriptFn } from '../src/lib/voice-inbox-transcribe.js';
import type { TypedRouteOutcome } from '../src/lib/voice-inbox-typed-route-action.js';

let tempDir: string;

// CFG is voice-inbox-fallback-typed.test.ts's fixture, verbatim (phase-C spec
// WP-C6): no pwaBrain — phase E places through the typed action regardless.
const CFG = { inboxTopic: '-100123_900', keywordTopics: { invoice: '-100123_5' } };

beforeEach(async () => {
  tempDir = await createTempPaHome();
  delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
});

afterEach(async () => {
  await cleanup(tempDir);
});

/** A StuckTaskRow fixture: 'pay the invoice please' (matches the keyword
 *  table's 'invoice' entry), created/updated 7 minutes before `now`. */
function baseTask(now: number): StuckTaskRow {
  const createdAt = new Date(now - 7 * 60_000).toISOString();
  return {
    task_id: 'vi-0000000000d1',
    tenant_id: 't-1',
    state: 'received',
    request_text: 'pay the invoice please',
    transcript: null,
    routed_to: null,
    conversation_id: 'vi-0000000000d1',
    created_at: createdAt,
    updated_at: createdAt,
    // v19 device metadata (AI-404) — the brain arm builds no injection text,
    // but the row type carries the columns its SELECT reads.
    device_os: null,
    device_install: null,
    device_timezone: null,
    device_locale: null,
  };
}

/** Records every call and returns a fixed exit code — the "runScript
 *  recorder returns code 0" convention this package's own tests use. */
function makeRunScriptRecorder(code = 0): { fn: RunScriptFn; calls: Array<{ script: string; args: string[] }> } {
  const calls: Array<{ script: string; args: string[] }> = [];
  const fn: RunScriptFn = async (script, args) => {
    calls.push({ script, args });
    return { stdout: '', stderr: '', code };
  };
  return { fn, calls };
}

describe('voice-inbox-fallback: the brain arm (phase C WP-C6)', () => {
  it('FB1: pwaBrain live — the typed arm places through the brain and the keyword table never runs', async () => {
    const now = Date.now();
    const task = baseTask(now);
    let typedCalls = 0;
    const typedRouteFn = async (): Promise<TypedRouteOutcome> => {
      typedCalls += 1;
      return { kind: 'placed', action: { kind: 'route', topicKey: '-100123_77', reason: 'r', basis: 'brain-place' }, scriptExit: 0 };
    };
    const { fn: runScript, calls } = makeRunScriptRecorder();
    const acted = await handleReceived(task, now, '/repo', '/ledger', { ...CFG, pwaBrain: 'live' }, { runScript, typedRouteFn });
    assert.equal(acted, true);
    assert.equal(typedCalls, 1);
    assert.equal(calls.length, 0);
  });

  it('FB2 (phase E): without pwaBrain the arm still places through the typed action — no keyword-table route', async () => {
    const now = Date.now();
    let typedCalls = 0;
    const calls: string[][] = [];
    const acted = await handleReceived(baseTask(now), now, '/repo', '/ledger', { ...CFG }, {
      runScript: async (_s: string, args: string[]) => {
        calls.push(args);
        return { stdout: '', stderr: '', code: 0 };
      },
      typedRouteFn: async () => {
        typedCalls += 1;
        return { kind: 'placed', action: { kind: 'route', topicKey: '-100123_5', reason: 'r', basis: 'keyword' }, scriptExit: 0 };
      },
    });
    assert.equal(acted, true);
    assert.equal(typedCalls, 1);
    assert.deepEqual(calls, []);
  });

  it('FB3: readFallbackAppConfig reads pwaBrain live from any model_router block in the raw reader', async () => {
    const cfgPath = join(tempDir, 'config.yaml');
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(
      cfgPath,
      'model_router:\n  table: []\nvoice_inbox:\n  inbox_topic: "0_0"\n',
      'utf8'
    );
    const cfg = readFallbackAppConfig();
    assert.equal(cfg.pwaBrain, 'live');
  });

  it('FB4: fallbackTypedRouteContext carries ladderMode no-judge (the backstop never judges)', () => {
    assert.deepEqual(
      fallbackTypedRouteContext({
        repoRoot: '/r',
        ledgerPath: '/l',
        cfg: { keywordTopics: {}, inboxTopic: '0_0', pwaBrain: 'live' },
        minutes: 12,
      }),
      {
        caller: 'voice-inbox-fallback',
        repoRoot: '/r',
        ledgerPath: '/l',
        fileConfig: { keywordTopics: {}, inboxTopic: '0_0', pwaBrain: 'live' },
        reasonSuffix: ' It waited 12 minutes for a worker first.',
        ladderMode: 'no-judge',
      }
    );
  });
});
