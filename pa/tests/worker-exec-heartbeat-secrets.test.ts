import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { runWithFailover } from '../src/workers.js';
import { flushLog } from '../src/lib/log.js';

/**
 * B3 verifier pin (2026-11-26): the lane heartbeat key and worker secrets
 * must BOTH reach the child env through the REAL failover ladder. The lane
 * hands PA_LANE_HEARTBEAT_FILE via RunOptions.getEnv — never options.env,
 * because runWithFailover replaces a truthy options.env with the
 * secret_allowlist-filtered subset (and a truthy env skips loadSecrets
 * entirely), so an env-carried key never reaches an allowlisted worker.
 * Each hop here runs a stub whose secret_allowlist names ONE key; both hops
 * write their received env to a probe file so BOTH failover hops are
 * asserted: allowlisted secret present, non-allowlisted secret dropped,
 * heartbeat key present.
 */

let tempDir: string;
let scriptDir: string;

const PROBE = `const { writeFileSync } = require('fs');
writeFileSync(process.argv[2], JSON.stringify({
  allowed: process.env.PA_TEST_SECRET_ALLOWED ?? null,
  denied: process.env.PA_TEST_SECRET_DENIED ?? null,
  hb: process.env.PA_LANE_HEARTBEAT_FILE ?? null,
}));
process.stdout.write('probe written');
`;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-hb-secrets-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
  await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
  await flushLog();
});

async function probeWorker(name: string, probePath: string, fail: boolean) {
  const script = await writeFile(join(scriptDir, `${name}.js`), fail
    ? `${PROBE}\nprocess.exit(1);\n`
    : PROBE, 'utf8').then(() => join(scriptDir, `${name}.js`));
  return {
    name,
    command: `"${process.execPath}"`,
    args: [script, probePath],
    check: 'echo ok',
    rate_limit_patterns: [],
    priority: fail ? 1 : 2,
    input_mode: 'arg' as const,
    check_timeout: 5,
    secret_allowlist: ['PA_TEST_SECRET_ALLOWED'],
  };
}

describe('heartbeat key rides getEnv beside allowlisted secrets (real failover ladder)', () => {
  it('B3HB: both hops see the allowlisted secret + heartbeat key; the non-allowlisted secret never reaches a child', async () => {
    await createTempSecrets(tempDir, '');
    const w1Probe = join(scriptDir, 'probe-w1.json');
    const w2Probe = join(scriptDir, 'probe-w2.json');
    await createTempConfig(tempDir, [
      await probeWorker('hbsec_w1', w1Probe, true), // fails -> failover
      await probeWorker('hbsec_w2', w2Probe, false),
    ]);
    const hbPath = join(scriptDir, 'tee.out');
    const { result, worker } = await runWithFailover('probe question', {
      timeout: 20,
      resource: 'topic-hbsec-1',
      // Truthy env: runWithFailover skips loadSecrets and filters THIS bag
      // per worker's secret_allowlist — exactly the real dispatch shape.
      env: { PA_TEST_SECRET_ALLOWED: 'secret-value', PA_TEST_SECRET_DENIED: 'must-not-leak' },
      getEnv: () => ({ PA_LANE_HEARTBEAT_FILE: hbPath }),
    });
    assert.equal(result.success, true, `the probe run must land on hop 2; got: ${result.error}`);
    assert.equal(worker, 'hbsec_w2', 'the failing hop 1 must fail over to hop 2');

    for (const [hop, probe] of [['w1', w1Probe], ['w2', w2Probe]] as const) {
      const seen = JSON.parse(await readFile(probe, 'utf8')) as Record<string, string | null>;
      assert.equal(seen.allowed, 'secret-value', `hop ${hop}: the allowlisted secret must reach the child`);
      assert.equal(seen.denied, null, `hop ${hop}: the non-allowlisted secret must be filtered out`);
      assert.equal(seen.hb, hbPath, `hop ${hop}: PA_LANE_HEARTBEAT_FILE must ride getEnv to the child`);
    }
  });
});
