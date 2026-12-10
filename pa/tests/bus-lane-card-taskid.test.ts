import './test-env-guard.js';
// Peer-turn lane card: the REAL deliverOperatorOutput door must return the new
// conversation's taskId. Only the python process is shimmed, and the shim runs
// the REAL machine_noise.classify the card writer applies before minting; it
// answers with the writer's real ack shapes (task_id, or the suppressed ack).
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { appendBusMessage, _resetBusQueueForTest } from '../src/lib/bus-queue.js';
import { deliverOperatorOutput } from '../src/lib/operator-output.js';

const REPO = join(__dirname, '..', '..', '..'); // pa/dist/tests -> repo root
const SCRIPTS = join(REPO, 'projects', 'voice-inbox', 'scripts');
const SHIM = `
import sys, json
sys.path.insert(0, sys.argv[1])
import machine_noise
a = sys.argv[2:]
skill = a[a.index('--skill') + 1]
title = a[a.index('--title') + 1]
rule = machine_noise.classify(skill, title)
print(json.dumps({'ok': True, 'suppressed': 'machine-noise', 'rule': rule}) if rule
      else json.dumps({'ok': True, 'task_id': 'vi-123456789abc', 'state': 'done', 'ref_id': 's-abcdef123456'}))
`;

let dir: string;
let savedDisabled: string | undefined;
beforeEach(async () => {
  savedDisabled = process.env.PA_NOTIFY_DISABLED; // the suite preload sets it; the door honors it
  delete process.env.PA_NOTIFY_DISABLED;
  dir = await createTempPaHome(); _resetBusQueueForTest();
});
afterEach(async () => {
  if (savedDisabled === undefined) delete process.env.PA_NOTIFY_DISABLED; else process.env.PA_NOTIFY_DISABLED = savedDisabled;
  _resetBusQueueForTest(); await cleanup(dir);
});

describe('bus-deliver lane turn card through the real door', () => {
  it('returns the minted conversation taskId for a turn envelope', async () => {
    const { runBusDeliver } = await import('../src/lib/bus-deliver.js') as any;
    await appendBusMessage({
      from: 'win/conv:vi-b00000000001', to: 'lane:0_0', body: 'please look at this',
      origin: { machine: 'win', profile: 'personal', acceptedAt: new Date().toISOString(), turn: true },
    } as any);
    let seen: { taskId?: string; reason?: string; delivered: boolean } | undefined;
    const deliverOutputFn = async (input: any) => {
      const res = await deliverOperatorOutput({
        ...input,
        opts: {
          ...input.opts,
          paHomeDir: dir,
          readSecretsFn: async () => ({}),
          loadConfigFn: async () => ({}),
          readRegistryFn: () => [],
          repoRootFn: async () => REPO,
          pythonFn: ((_py: string, argv: string[], o: any) =>
            spawn('python3', ['-c', SHIM, SCRIPTS, ...argv.slice(1)], o)) as any,
        },
      });
      seen = res;
      // End the sweep at the door: hiding the taskId skips the turn start.
      return { ...res, taskId: undefined };
    };
    await runBusDeliver({ now: Date.now(), everyMs: 30_000 }, {
      loadConfigFn: async () => ({}),
      deliverOutputFn,
      notifyFn: async () => ({ sent: true, suppressed: false }),
    } as any).catch(() => undefined);
    assert.ok(seen, 'the door was called');
    assert.equal(seen!.delivered, true);
    assert.equal(seen!.taskId, 'vi-123456789abc');
  });
});
