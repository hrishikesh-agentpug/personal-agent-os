import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STEER_RESUME_CACHE_MS,
  _resetSteerResumeCacheForTest,
  readSteerResumeCached,
  readVoiceInboxRoutingFileConfig,
  resolveVoiceInboxDefaultTopic,
} from '../src/lib/voice-inbox-routing-config.js';

function withTempConfig(yaml: string, run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'pa-voice-routing-config-'));
  try {
    const path = join(dir, 'config.yaml');
    writeFileSync(path, yaml, 'utf8');
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('readVoiceInboxRoutingFileConfig', () => {
  it('a voice_inbox_routing block is ignored (retired in unified routing brain phase E)', () => {
    withTempConfig('voice_inbox:\n  inbox_topic: "-1_1"\nvoice_inbox_routing:\n  enabled: true\n  act_confidence: 0.8\n', (path) => {
      assert.deepEqual(readVoiceInboxRoutingFileConfig(path), { keywordTopics: {}, inboxTopic: '-1_1' });
    });
  });

  it('readVoiceInboxRoutingFileConfig reads inbox_topic, default_topic and lowercased keyword topics', () => {
    withTempConfig(
      'voice_inbox:\n  inbox_topic: "-100123_900"\n  default_topic: " -100123_5 "\nvoice_inbox_fallback:\n  keyword_topics:\n    Invoice: "-100123_5"\n    bad: "nope"\n',
      (path) => {
        assert.deepEqual(readVoiceInboxRoutingFileConfig(path), {
          keywordTopics: { invoice: '-100123_5' },
          inboxTopic: '-100123_900',
          defaultTopic: '-100123_5',
        });
      }
    );
    assert.deepEqual(readVoiceInboxRoutingFileConfig(join(tmpdir(), 'pa-voice-routing-config-missing', 'config.yaml')), {
      keywordTopics: {},
    });
  });
});

describe('resolveVoiceInboxDefaultTopic', () => {
  it('resolveVoiceInboxDefaultTopic prefers env, then config, then (WP-12: the telegram-default rung is gone), then the inbox chat thread 0', () => {
    assert.deepEqual(
      resolveVoiceInboxDefaultTopic({ env: { PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC: '-1_2' } as NodeJS.ProcessEnv }),
      { topic: '-1_2', source: 'env' }
    );
    assert.deepEqual(resolveVoiceInboxDefaultTopic({ env: {} as NodeJS.ProcessEnv, configDefault: '-1_3' }), {
      topic: '-1_3',
      source: 'config',
    });
    assert.deepEqual(
      resolveVoiceInboxDefaultTopic({ env: {} as NodeJS.ProcessEnv, inboxTopic: '-100123_900' }),
      { topic: '-100123_0', source: 'inbox-chat' }
    );
    assert.equal(
      resolveVoiceInboxDefaultTopic({ env: { PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC: 'bad' } as NodeJS.ProcessEnv }),
      undefined
    );
  });

  // (the four telegram-default rung tests died with the rung at WP-12)
});

describe('readVoiceInboxRoutingFileConfig — channels block (WP-12: raw passthrough only)', () => {
  it('the raw channels block rides the file config verbatim; absent stays omitted', () => {
    withTempConfig(
      'voice_inbox:\n  inbox_topic: "0_0"\nchannels:\n  telegram:\n    enabled: true\n    default_conversation: "-1000000000000_0"\n  pwa:\n    enabled: true\n',
      (path) => {
        const cfg = readVoiceInboxRoutingFileConfig(path);
        assert.deepEqual(cfg.channels, {
          telegram: { enabled: true, default_conversation: '-1000000000000_0' },
          pwa: { enabled: true },
        });
        // (the resolver's telegram-default rung died with the bot at WP-12)
      }
    );
    withTempConfig('voice_inbox:\n  inbox_topic: "0_0"\n', (path) => {
      const cfg = readVoiceInboxRoutingFileConfig(path);
      assert.equal(cfg.channels, undefined);
      assert.equal('channels' in cfg, false);
    });
    // A malformed block (a scalar, not a map) reads as absent, never crashes.
    withTempConfig('voice_inbox:\n  inbox_topic: "0_0"\nchannels: "oops"\n', (path) => {
      const cfg = readVoiceInboxRoutingFileConfig(path);
      assert.equal(cfg.channels, undefined);
      assert.equal('channels' in cfg, false);
    });
  });
});

// Unified-routing-brain phase B, K1 (PHASE-B-SPEC §4.1 Edit 4) and phase C,
// K-C1/K-C3 (PHASE-C-SPEC §4.1 Edit 4). A `model_router` mapping means the brain
// decides: the reader reports `pwaBrain: 'live'` and the backup judge's budget
// (the typed-route drain re-derives its attempt deadline from it). Unset fields
// are omitted, exactly like the neighbours.
describe('readVoiceInboxRoutingFileConfig — model_router brain intake and judge budget (K1/K-C1/K-C3)', () => {
  it('VR3: a model_router mapping reads pwaBrain live; no block leaves it out', () => {
    withTempConfig('model_router:\n  table: []\n', (path) => {
      assert.equal(readVoiceInboxRoutingFileConfig(path).pwaBrain, 'live');
    });
    withTempConfig('voice_inbox:\n  inbox_topic: "0_0"\n', (path) => {
      const cfg = readVoiceInboxRoutingFileConfig(path);
      assert.equal(cfg.pwaBrain, undefined);
      assert.equal('pwaBrain' in cfg, false);
      assert.equal('judgeFallback' in cfg, false);
    });
  });

  it('VR4: a model_router that is not a mapping yields no pwaBrain and no judge budget', () => {
    for (const body of ['model_router: "yes"\n', 'model_router:\n  - a\n', 'model_router: 3\n']) {
      withTempConfig(body, (path) => {
        const cfg = readVoiceInboxRoutingFileConfig(path);
        assert.equal('pwaBrain' in cfg, false, body);
        assert.equal('judgeFallback' in cfg, false, body);
      });
    }
  });

  it('VR6: retired keys in the block (enabled, channels, conversation_mode) change nothing', () => {
    withTempConfig(
      'voice_inbox:\n  inbox_topic: "0_0"\n  conversation_mode: parallel\nmodel_router:\n  enabled: false\n  channels:\n    pwa: shadow\n',
      (path) => {
        assert.deepEqual(readVoiceInboxRoutingFileConfig(path), {
          keywordTopics: {},
          inboxTopic: '0_0',
          pwaBrain: 'live',
          judgeFallback: { timeoutMs: 90000 },
        });
      }
    );
  });

  it('RC1: the judge budget reads ladder.judge_fallback.timeout_ms', () => {
    withTempConfig(
      'model_router:\n  ladder:\n    judge_fallback:\n      timeout_ms: 30000\n',
      (path) => {
        assert.deepEqual(readVoiceInboxRoutingFileConfig(path).judgeFallback, { timeoutMs: 30000 });
      }
    );
  });

  it('RC3: no usable timeout_ms reads the 90000 default', () => {
    withTempConfig('model_router:\n  ladder:\n    judge_fallback:\n      timeout_ms: x\n', (path) => {
      assert.deepEqual(readVoiceInboxRoutingFileConfig(path).judgeFallback, { timeoutMs: 90000 });
    });
    // Out of the 5000..600000 domain falls back the same way (the raw reader
    // must not hand the drain a budget the typed parser would have dropped).
    withTempConfig('model_router:\n  ladder:\n    judge_fallback:\n      timeout_ms: 700000\n', (path) => {
      assert.deepEqual(readVoiceInboxRoutingFileConfig(path).judgeFallback, { timeoutMs: 90000 });
    });
    withTempConfig('model_router:\n  ladder: {}\n', (path) => {
      assert.deepEqual(readVoiceInboxRoutingFileConfig(path).judgeFallback, { timeoutMs: 90000 });
    });
  });

  it('RC4 (guard): voice_inbox.filing_placement is IGNORED in TS — it is a python-only knob', () => {
    // K-C5 deliberately gets NO TS field (PHASE-C-SPEC §4.1 Edit 4a): the mode's
    // whole effect rides on whether the python caller passes `--dry-run`. This
    // row pins that the key is not mirrored, so a future edit that re-adds a TS
    // `filingPlacement` reader fails here rather than creating a second source
    // of truth for a python-only fact.
    withTempConfig('voice_inbox:\n  inbox_topic: "0_0"\n  filing_placement: live\n', (path) => {
      assert.deepEqual(readVoiceInboxRoutingFileConfig(path), { keywordTopics: {}, inboxTopic: '0_0' });
    });
  });
});

// AI-431 SR-WPB (`voice_inbox.steer_resume`): Redirect-now on a resumable
// same-CLI session stops and resumes it instead of cancelling. Default OFF —
// the rollout default is today's cancel arm, so an absent key MUST read false.
describe('readSteerResumeCached — voice_inbox.steer_resume (AI-431 SR-WPB)', () => {
  it('SR1: steer_resume: true reads true; the ABSENT key defaults TRUE (flipped with follow-ups v2, 2026-11-15)', () => {
    withTempConfig('voice_inbox:\n  inbox_topic: "0_0"\n  steer_resume: true\n', (path) => {
      assert.equal(readVoiceInboxRoutingFileConfig(path).steerResume, true);
      _resetSteerResumeCacheForTest();
      assert.equal(readSteerResumeCached(0, path), true, 'cold read: flag on');
    });
    // The absent-key default is the load-bearing row: since follow-ups v2 a
    // redirect continues the same CLI session unless the operator opts out.
    // The raw reader still leaves the key unset; the cached reader says on.
    withTempConfig('voice_inbox:\n  inbox_topic: "0_0"\n', (path) => {
      const cfg = readVoiceInboxRoutingFileConfig(path);
      assert.equal(cfg.steerResume, undefined);
      assert.equal('steerResume' in cfg, false);
      _resetSteerResumeCacheForTest();
      assert.equal(readSteerResumeCached(0, path), true, 'absent key = flag on');
    });
  });

  it('SR2: a non-boolean value is never the boolean — it falls to the default (on); only an explicit false turns it off', () => {
    withTempConfig('voice_inbox:\n  steer_resume: "true"\n', (path) => {
      const cfg = readVoiceInboxRoutingFileConfig(path);
      assert.equal(cfg.steerResume, undefined, 'the yaml string "true" is not the boolean');
      assert.equal('steerResume' in cfg, false);
      _resetSteerResumeCacheForTest();
      assert.equal(readSteerResumeCached(0, path), true, 'unset ⇒ the default');
    });
    withTempConfig('voice_inbox:\n  steer_resume: 1\n', (path) => {
      _resetSteerResumeCacheForTest();
      assert.equal(readSteerResumeCached(0, path), true, 'a number is not the boolean ⇒ the default');
    });
    // An explicit false reads false through the reader too.
    withTempConfig('voice_inbox:\n  steer_resume: false\n', (path) => {
      _resetSteerResumeCacheForTest();
      assert.equal(readSteerResumeCached(0, path), false);
    });
  });

  it('SR3: readSteerResumeCached caches for the same 5 s window, then re-reads', () => {
    _resetSteerResumeCacheForTest();
    try {
      withTempConfig('voice_inbox:\n  steer_resume: true\n', (path) => {
        assert.equal(readSteerResumeCached(0, path), true, 'cold read');
        writeFileSync(path, 'voice_inbox:\n  steer_resume: false\n', 'utf8');
        assert.equal(readSteerResumeCached(1000, path), true, 'inside the window: the cached value');
        assert.equal(readSteerResumeCached(STEER_RESUME_CACHE_MS, path), false, 'at the window: re-read from disk');
      });
    } finally {
      _resetSteerResumeCacheForTest();
    }
  });
});
