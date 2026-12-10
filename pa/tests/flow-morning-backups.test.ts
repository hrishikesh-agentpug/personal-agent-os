// flow.backup_machines (2026-12-10): the morning check expects a nightly backup only from the listed machines.
// The operator runs the nightly push from the Mac alone; Windows shares its branch through the 15-minute exchange.
// Each case drives the real config parser and the real morning evaluation with a staged night and staged status refs.
import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitWorkflow } from '../src/config.js';
import { resolveFlow, resolveTrunkRefs } from '../src/lib/git-cadence.js';
import { evalMorning } from '../src/lib/flow/detectors.js';
import type { FlowContext } from '../src/lib/flow/run-git.js';

const NIGHT = '2026-12-10';
// 07:00 the next morning: the night 23:00-06:00 has finished.
const NOW = new Date(2026, 11, 11, 7, 0, 0);
const backupAt = new Date(2026, 11, 10, 22, 40, 0).toISOString();

function ctxFrom(flowYaml: Record<string, unknown>): FlowContext {
  const gw = parseGitWorkflow({ enabled: true, refs: { machine: 'mac', private_remote: 'private', machine_branch: 'mac', public_remote: 'public', merge_branch: 'merge', release_branch: 'main' }, flow: flowYaml });
  return { trunk: '/nonexistent', paHome: '/nonexistent', degenerate: false, refs: resolveTrunkRefs(gw), flow: resolveFlow(gw) };
}

const nights = [{ v: 1 as const, night: NIGHT, event: 'terminal' as const, at: new Date(2026, 11, 11, 1, 0, 0).toISOString(), runId: 'r1', result: 'RELEASE QUIET', class: 'quiet' as const, reason: null, detail: null }];
const status = { mac: { v: 1, machine: 'mac', at: backupAt, phase: 'backup-done', run: null, heartbeatAt: backupAt, night: null, result: null } };
const reasons = (ctx: FlowContext): string[] => evalMorning(ctx, NOW, null, { nights, status }).alarms.map((a) => a.reason);

const base = { role: 'publisher', machines: ['mac', 'windows'], nightly: { start: '23:00', deadline: '06:00' } };

describe('morning check: flow.backup_machines', () => {
  it('only the Mac pushes nightly: its backup is enough, Windows is not reported missing', () => {
    assert.deepEqual(reasons(ctxFrom({ ...base, backup_machines: ['mac'] })), []);
  });

  it('the check can fail: without the key every machine must back up, so Windows is missing', () => {
    assert.deepEqual(reasons(ctxFrom(base)), ['backup-missing:windows']);
  });

  it('a listed machine that did not back up is still reported', () => {
    assert.deepEqual(reasons(ctxFrom({ ...base, backup_machines: ['mac', 'windows'] })), ['backup-missing:windows']);
  });

  it('a malformed value is ignored with a warning and falls back to every machine', () => {
    const warn = console.warn; const seen: string[] = [];
    console.warn = (m: string) => { seen.push(String(m)); };
    try {
      assert.deepEqual(reasons(ctxFrom({ ...base, backup_machines: 'mac' })), ['backup-missing:windows']);
    } finally { console.warn = warn; }
    assert.ok(seen.some((m) => m.includes('flow.backup_machines')), seen.join('\n'));
  });
});
