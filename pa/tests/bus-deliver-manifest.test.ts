import './test-env-guard.js';
// WP-G (cli-fleet wave, 2026-10-30): bus-deliver's claude-pipe FAMILY is
// manifest-fed (<PA_HOME>/cli-fleet/*.json `delivery.pipe_family`), built-ins
// stay the defaults, and a corrupt/missing manifest dir fails open.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { registerBusAddress, sendBusMessage, _resetBusQueueForTest } from '../src/lib/bus-queue.js';
import { runBusDeliver, claudePipeWorkers, CLAUDE_PIPE_WORKERS } from '../src/lib/bus-deliver.js';
import type { BusDeliverDeps } from '../src/lib/bus-deliver.js';
import { readDeliveryArms } from '../src/lib/cli-fleet.js';
import type { PaConfig } from '../src/types.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

let dir: string;

const ADDR = 'fakecli@r#1';
const PID = 52525;
const PIPE = '\\\\.\\pipe\\LOCAL\\cc-msg-fake111';
const TOKEN = 'cd'.repeat(16);

function ctx(): MaintenanceJobContext {
  return { now: Date.now(), everyMs: 30_000 };
}

function writeFleet(name: string, delivery: unknown): void {
  const d = join(dir, 'cli-fleet');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${name}.json`), JSON.stringify({ name, delivery }), 'utf8');
}

async function pipeDeps(): Promise<{ deps: BusDeliverDeps; sends: string[] }> {
  const sessionsDir = join(dir, 'claude-sessions');
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(join(sessionsDir, `${PID}.json`), JSON.stringify({ messagingSocketPath: PIPE, peerProtocol: 1 }), 'utf8');
  await writeFile(join(sessionsDir, `${PID}.abc123.key`),
    JSON.stringify({ peerToken: TOKEN, procStartFt: '133000000000000000', pidDomain: '0123456789abcdef' }), 'utf8');
  const sends: string[] = [];
  const deps: BusDeliverDeps = {
    nowFn: () => Date.now() + 300_000, // past the ladder's 120 s grace
    loadConfigFn: async () => ({}) as unknown as PaConfig,
    isAliveFn: async () => true,
    sessionsDirFn: () => sessionsDir,
    pipeSendFn: async (pipePath: string) => { sends.push(pipePath); },
  };
  return { deps, sends };
}

async function seedFakeRow(): Promise<void> {
  await registerBusAddress(ADDR, {
    capabilities: ['hooks', 'inject-claude-pipe'],
    worker: 'fakecli',
    pid: PID,
    claudePipe: PIPE,
  });
}

beforeEach(async () => {
  dir = await createTempPaHome();
  _resetBusQueueForTest();
});

afterEach(async () => {
  _resetBusQueueForTest();
  await cleanup(dir);
});

describe('bus-deliver manifest-driven pipe family (WP-G)', () => {
  it('claudePipeWorkers() = built-ins when no manifest dir exists', () => {
    assert.deepEqual([...claudePipeWorkers(dir)], [...CLAUDE_PIPE_WORKERS]);
  });

  it('a pipe_family:true manifest provider joins the family; built-ins stay', () => {
    writeFleet('fakecli', { arm: 'claude-pipe', listener_flag: null, pipe_family: true });
    const w = claudePipeWorkers(dir);
    assert.ok(w.includes('fakecli'));
    for (const b of CLAUDE_PIPE_WORKERS) assert.ok(w.includes(b), `built-in ${b} kept`);
  });

  it('pipe_family:false (drain-only) provider does not join the family', () => {
    writeFleet('quietcli', { arm: 'drain-only', listener_flag: null, pipe_family: false });
    assert.ok(!claudePipeWorkers(dir).includes('quietcli'));
    assert.deepEqual(readDeliveryArms(dir)['quietcli'], { arm: 'drain-only', listener_flag: null, pipe_family: false });
  });

  it('corrupt / off-schema manifest files fail open to the built-ins verbatim', () => {
    const d = join(dir, 'cli-fleet');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'broken.json'), '{ not json', 'utf8');
    writeFileSync(join(d, 'badarm.json'), JSON.stringify({ name: 'badarm', delivery: { arm: 'teleport', pipe_family: true } }), 'utf8');
    writeFileSync(join(d, 'notmap.json'), '[1,2]', 'utf8');
    assert.deepEqual(readDeliveryArms(dir), {});
    assert.deepEqual([...claudePipeWorkers(dir)], [...CLAUDE_PIPE_WORKERS]);
  });

  it('REAL consumer: a registry row for a manifest pipe_family provider routes to the claude-pipe arm', async () => {
    writeFleet('fakecli', { arm: 'claude-pipe', listener_flag: null, pipe_family: true });
    await seedFakeRow();
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'hello fakecli' });
    const { deps, sends } = await pipeDeps();
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 1, 'manifest-declared family member must be delivered');
    assert.deepEqual(sends, [PIPE]);
  });

  it('REAL consumer: without the manifest row the same registry row is skipped unsupported-injector', async () => {
    await seedFakeRow();
    await sendBusMessage({ from: 'cli@a', to: ADDR, body: 'hello fakecli' });
    const { deps, sends } = await pipeDeps();
    const result = await runBusDeliver(ctx(), deps);
    assert.equal(result.touched, 0);
    assert.equal(sends.length, 0);
    const detail = result.detail as { skipped?: Record<string, string> } | undefined;
    assert.equal(detail?.skipped?.[ADDR], 'unsupported-injector');
  });
});
