// Retired per-change switches on the pa router/config side (retire-switches
// wave, PK-A). One config file carrying every retired key must parse with zero
// warnings and drive the router exactly like the same file without them:
// block present = the router decides, backup judge on, scoring live, pins inert.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideLaneDispatch } from '../src/lib/model-router/dispatch-decision.js';
import type { LaneDispatchInput } from '../src/lib/model-router/dispatch-decision.js';
import type { RouteTurnInput, RouteTurnResult } from '../src/lib/model-router/router.js';
import { parseConfigTextCapturingWarnings } from '../src/config.js';
import { readVoiceInboxRoutingFileConfig } from '../src/lib/voice-inbox-routing-config.js';
import type { PaConfig } from '../src/types.js';

const NEW = `
workers:
  - { name: agy, command: echo, args: [], check: "true" }
  - { name: codex, command: echo, args: [], check: "true" }
model_router:
  table:
    - { worker: codex, max_tier: rich_toolchain, max_score: 5 }
`;

const OLD = `${NEW}  enabled: false
  surfaces: { dispatch: shadow, resume: shadow }
  channels: { pwa: shadow }
  deprecate_pins: false
  scoring: { enabled: off }
  ladder: { judge_fallback: { enabled: false } }
  effort_ratchet: { enabled: false }
  profiles: { enabled: false }
  autopilot: { enabled: false }
thread_brain_turns: { enabled: false }
bot: { engine: { pwa: lanes, telegram: threads }, chat_lane: { enabled: true } }
routing_policy: {}
voice_inbox_routing: {}
voice_inbox: { conversation_mode: parallel }
`;

const ROUTED: RouteTurnResult = {
  tier: 'quick_lookup',
  score: 2,
  chosen: { worker: 'codex', outcome: 'applied' },
  chain: [{ worker: 'codex', p: 0.9 }],
  hops: [{ worker: 'codex' }],
  outcome: 'routed',
  reason: 'table-rank',
};

const CASES: Array<[string, string]> = [['NEW', NEW], ['OLD', OLD]];

function parse(text: string): { config: PaConfig; warnings: string[] } {
  return parseConfigTextCapturingWarnings(text, '/tmp/retired-switches-router-e2e.yaml');
}

describe('retired router switches (PK-A)', () => {
  it('RA4 OLD: every retired key is ignored without a single [config] warning', () => {
    const { warnings } = parse(OLD);
    assert.deepEqual(warnings, []);
  });

  for (const [label, text] of CASES) {
    it(`RA1 ${label}: a lane pin never steers a router-decided turn`, async () => {
      const { config } = parse(text);
      const input = {
        laneKey: '0_5001',
        taskIds: ['vi-0123456789ab'],
        laneText: 'lane text',
        config: { workers: config.workers, bg_tasks: {}, model_router: config.model_router },
        lanePin: 'agy',
        routeTurnFn: async (_i: RouteTurnInput) => ROUTED,
        readRequests: () => new Map(),
        now: new Date('2026-12-01T00:00:00Z'),
      } as unknown as LaneDispatchInput;
      const decision = await decideLaneDispatch(input);
      assert.deepEqual(decision.bag?.candidateOrder, ['codex']);
    });

    it(`RA2 ${label}: the routing-config reader reports a live brain and the default judge budget`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'rs-router-e2e-'));
      try {
        const path = join(dir, 'config.yaml');
        writeFileSync(path, text);
        const cfg = readVoiceInboxRoutingFileConfig(path);
        assert.equal(cfg.pwaBrain, 'live');
        assert.deepEqual(cfg.judgeFallback, { timeoutMs: 90000 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it(`RA3 ${label}: the parsed config carries no retired field and always configures the judge`, () => {
      const { config } = parse(text);
      assert.deepEqual(config.model_router?.ladder?.judge_fallback, { timeout_ms: 90000, max_concurrent: 2 });
      const keys = Object.keys(config.model_router ?? {});
      for (const gone of ['enabled', 'surfaces', 'channels', 'deprecate_pins', 'autopilot']) {
        assert.ok(!keys.includes(gone), `model_router.${gone} must not be parsed`);
      }
      assert.equal((config as unknown as Record<string, unknown>).bot, undefined);
      assert.equal((config as unknown as Record<string, unknown>).thread_brain_turns, undefined);
    });
  }
});
