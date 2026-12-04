import './test-env-guard.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildProfile, renderText, collectProbes, type ProbeResults } from '../src/commands/doctor.js';
import { paHome } from '../src/paths.js';

/**
 * pa doctor's integrations arm (phase-5a WP-F): the `integ` renderText rows
 * and the collectProbes read of ~/.pa/integrations/installed.json. Pure parts
 * plus the one collectProbes call — live worker/telegram probes run but are
 * not asserted on.
 */

function fixtureProfile(partial?: Partial<ProbeResults>): ProbeResults {
  return {
    os: { platform: 'win32', release: '10', arch: 'x64' },
    shell: { powershell: true, pwsh: false, bash: false },
    cpus: 4,
    memTotalBytes: 8 * 1024 ** 3,
    disk: [],
    paHome: 'D:/fake-home',
    paths: { repoRoot: 'D:/test', nodeVersion: 'v22' },
    schedulerBackend: 'unknown',
    // (telegramDirect row deleted post-WP-12)
    workers: [],
    coexistence: [],
    ...partial,
  };
}

describe('pa doctor integrations arm', () => {
  let paHomeDir: string;
  const savedPaHome = process.env.PA_HOME;

  before(() => {
    paHomeDir = mkdtempSync(join(tmpdir(), 'integ-doctor-'));
    process.env.PA_HOME = paHomeDir;
  });

  after(() => {
    process.env.PA_HOME = savedPaHome;
    rmSync(paHomeDir, { recursive: true, force: true });
  });

  it('renderText prints the exact integ line', () => {
    const entry = {
      name: 'demo',
      status: 'healthy' as const,
      ref: 'abcdef1abc1234abc1234abc1234abc1234abcd',
      checkedAt: '2026-09-26T01:23:45.678Z',
      warnings: [] as string[],
    };
    const text = renderText(buildProfile(fixtureProfile({ integrations: [entry] })));
    assert.ok(
      text.includes('integ      demo healthy ref=abcdef1 checked=2026-09-26T01:23:45.678Z warnings=none'),
      `exact integ line missing from:\n${text}`,
    );
  });

  it('a profile without integrations renders and round-trips as JSON', () => {
    // Optional-field control: a profile WITHOUT the integrations key (the
    // tolerant form doctor.test.ts / doctor-coexistence.test.ts fixtures use).
    const bare = fixtureProfile();
    assert.equal('integrations' in bare, false);
    const text = renderText(buildProfile(bare));
    assert.ok(!text.includes('integ      '));
    const profile = buildProfile(bare);
    assert.equal(profile.integrations, undefined);
    const roundTrip = JSON.parse(JSON.stringify(profile));
    assert.deepEqual(roundTrip, JSON.parse(JSON.stringify(profile)));
  });

  it('collectProbes reads installed.json from PA_HOME', async () => {
    mkdirSync(join(paHome(), 'integrations'), { recursive: true });
    writeFileSync(
      join(paHome(), 'integrations', 'installed.json'),
      JSON.stringify({
        schema: 1,
        integrations: {
          demo: {
            name: 'demo',
            repo: 'file:///tmp/demo',
            ref: 'abcdef1abc1234abc1234abc1234abc1234abcd',
            origin: 'overlay',
            installedAt: '2026-09-26T00:00:00.000Z',
            updatedAt: '2026-09-26T00:00:00.000Z',
            skill: { name: 'demo-skill', path: join(paHomeDir, 'skills', 'demo-skill', 'skill.md'), sha256: '0'.repeat(64) },
            adapt: { mode: 'none', status: 'skipped', at: '2026-09-26T00:00:00.000Z', detail: 'not needed' },
            health: { status: 'degraded', checkedAt: '2026-09-26T01:00:00.000Z', detail: 'exit 1: down', consecutiveFailures: 1 },
            warnings: ['adapt-failed'],
          },
        },
      }),
      'utf8',
    );
    const probes = await collectProbes();
    assert.deepEqual(probes.integrations, [
      {
        name: 'demo',
        status: 'degraded',
        ref: 'abcdef1abc1234abc1234abc1234abc1234abcd',
        checkedAt: '2026-09-26T01:00:00.000Z',
        warnings: ['adapt-failed'],
      },
    ]);
  });
});
