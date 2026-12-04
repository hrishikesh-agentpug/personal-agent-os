import './test-env-guard.js';
// P8 (bus-unify SPEC §5 P8): `pa bus status` renders the JSON-lines ledger
// (§3.5) and the link-health file. R1: black-box `node pa/dist/bin/pa.js`
// against a mkdtemp PA_HOME seeded through the real ledger writer.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import { appendLedger } from '../src/lib/bus-acks.js';

const PA_JS = join(__dirname, '..', 'bin', 'pa.js');
let home: string;

beforeEach(async () => {
  home = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(home);
});

function status(args: string[] = []): { status: number; lines: string[]; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, PA_HOME: home, PA_NOTIFY_DISABLED: '1' };
  for (const k of ['PA_BUS_ADDRESS', 'PA_BUS_SESSION', 'PA_WORKER']) delete env[k];
  const r = spawnSync(process.execPath, [PA_JS, 'bus', 'status', ...args], { env, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status ?? -1, lines: (r.stdout ?? '').split('\n').filter((l) => l !== ''), stderr: r.stderr ?? '' };
}

const A = 'bus-aaaaaaaaaaaa';
const B = 'bus-bbbbbbbbbbbb';
const C = 'bus-cccccccccccc';

async function seed(): Promise<void> {
  await appendLedger({ id: A, dir: 'out', peer: 'win', state: 'spooled', ts: '2026-11-30T10:00:00.000Z', to: 'claude@x#1' });
  await appendLedger({ id: A, dir: 'out', peer: 'win', state: 'accepted', ts: '2026-11-30T10:00:05.000Z', to: 'claude@x#1' });
  await appendLedger({ id: A, dir: 'out', peer: 'win', state: 'consumed', ts: '2026-11-30T10:05:00.000Z', to: 'claude@x#1', reader: 'claude@x#1' });
  await appendLedger({ id: B, dir: 'out', peer: 'win', state: 'spooled', ts: '2026-11-30T11:00:00.000Z', to: 'conv:vi-0123456789ab' });
  await appendLedger({ id: B, dir: 'out', peer: 'win', state: 'refused', reason: 'unknown-addressee', ts: '2026-11-30T11:00:03.000Z', to: 'conv:vi-0123456789ab' });
  await appendLedger({ id: C, dir: 'in', peer: 'win', state: 'accepted', ts: '2026-11-30T12:00:00.000Z', to: 'claude@y#2', deliveredTo: 'claude@y#2' });
  mkdirSync(join(home, 'bus'), { recursive: true });
  writeFileSync(join(home, 'bus', 'link-health.json'), JSON.stringify({
    win: { lastAttemptAt: '2026-11-30T12:00:01.000Z', lastOkAt: '2026-11-30T12:00:00.500Z', lastError: null, consecutiveFailures: 0, lastReceiptAt: '2026-11-30T12:00:00.900Z' },
    aws: { lastAttemptAt: '2026-11-30T09:00:00.000Z', lastOkAt: null, lastError: 'transport-failed', consecutiveFailures: 3, lastReceiptAt: null },
  }), 'utf8');
}

describe('pa bus status (P8)', () => {
  it('renders the ledger newest first and the links, exactly as SPEC §5 P8 shows', async () => {
    await seed();
    const r = status();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, [
      'cross-machine mail (newest first):',
      `${C}  in  win  accepted  -  2026-11-30T12:00:00.000Z  claude@y#2`,
      `${B}  out  win  refused  unknown-addressee  2026-11-30T11:00:03.000Z  conv:vi-0123456789ab`,
      `${A}  out  win  consumed  -  2026-11-30T10:05:00.000Z  claude@x#1`,
      'links:',
      'aws  last ok never  last error transport-failed  failures 3  last receipt never',
      'win  last ok 2026-11-30T12:00:00.500Z  last error none  failures 0  last receipt 2026-11-30T12:00:00.900Z',
    ]);
  });

  it('with an id prints every ledger line for that id in time order, as JSON lines', async () => {
    await seed();
    const r = status([A]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.lines.length, 3);
    const parsed = r.lines.map((l) => JSON.parse(l));
    assert.deepEqual(parsed.map((p) => p.state), ['spooled', 'accepted', 'consumed']);
    assert.ok(parsed.every((p) => p.id === A));
    assert.equal(parsed[2].reader, 'claude@x#1');
  });

  it('an empty ledger and no links prints (no cross-machine mail)', () => {
    const r = status();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, ['(no cross-machine mail)']);
  });

  it('never splits JSON lines on whitespace (WAVE-NOTES item)', async () => {
    await appendLedger({ id: C, dir: 'out', peer: 'win', state: 'failed', reason: 'transport-failed', ts: '2026-11-30T12:00:00.000Z', to: 'claude@y#2' });
    const r = status();
    assert.equal(r.lines.some((l) => l.startsWith('{')), false, r.lines.join('\n'));
    assert.ok(r.lines.includes(`${C}  out  win  failed  transport-failed  2026-11-30T12:00:00.000Z  claude@y#2`), r.lines.join('\n'));
  });
});
