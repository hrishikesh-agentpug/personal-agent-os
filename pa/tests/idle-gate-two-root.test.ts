/**
 * WP-A SET completion — idle-gate two-root lock test.
 *
 * root-callers.json classifies idle-gate.ts's announceGatedStart site as F
 * ("root used only for the bus address repo slug — no git or path access";
 * the provisional SET was CORRECTED there). F sites are not edited (spec
 * 5.7 step 2), so this file pins that ruling: the gated-start bus from-
 * address is the FRAMEWORK repo's slug in single AND two-root mode (the
 * identity never moves to P), and the legacy repoRootFn seam still wins
 * over the module default. If a future change points the default at the
 * profile root, the second assertion below goes red.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { announceGatedStart, IDLE_GATE_BUS_FROM_PREFIX } from '../src/lib/idle-gate.js';
import { frameworkRoot, resetRootsCacheForTests } from '../src/lib/roots.js';
import { busRepoSlug } from '../src/lib/observations.js';

let base: string;
let P: string;
let F: string;
let expectedFrom: string;

async function withRootsEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  resetRootsCacheForTests();
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetRootsCacheForTests();
  }
}

/** One announce with one live bus consumer; returns the `from` address used. */
async function captureFrom(deps: { repoRootFn?: () => Promise<string> }): Promise<string> {
  const seen: Array<{ from: string; to: string }> = [];
  const sent = await announceGatedStart(
    { kind: 'job', name: 'two-root-probe', gate: 'idle', holds: ['nothing'] },
    {
      readBusRegistryFn: async () => ({
        'consumer@bus': { capabilities: ['hooks'], pid: process.pid, createdAt: new Date().toISOString() },
      }),
      readBusCursorFn: async () => ({ last_event_at: new Date().toISOString() }),
      isProcessAliveFn: () => true,
      appendBusMessageFn: async (m) => {
        seen.push({ from: m.from, to: m.to });
        return {};
      },
      ...(deps.repoRootFn ? { repoRootFn: deps.repoRootFn } : {}),
    },
  );
  assert.equal(sent.sent, 1, 'the announcement should reach the one live consumer');
  assert.equal(seen.length, 1);
  return seen[0].from;
}

beforeEach(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-idle-2root-')));
  P = join(base, 'profile');
  mkdirSync(P, { recursive: true });
  const r = spawnSync('git', ['init', '-q'], { cwd: P, encoding: 'utf8' });
  assert.equal(r.status, 0, 'git init');
  writeFileSync(
    join(P, 'pa-profile.json'),
    JSON.stringify({ kind: 'profile', contract: 1, profile: 'personal', backlog_prefix: 'AI' }),
  );
  F = await frameworkRoot(__filename);
  expectedFrom = `${IDLE_GATE_BUS_FROM_PREFIX}@${busRepoSlug(F)}`.slice(0, 64);
});

afterEach(async () => {
  await rmSync(base, { recursive: true, force: true });
});

describe('idle-gate two-root (WP-A: F-class site lock)', () => {
  it('bus from-address is the FRAMEWORK slug in single mode and stays identical in two-root mode', async () => {
    const fromSingle = await withRootsEnv({ PA_PROFILE_ROOT: undefined }, async () => captureFrom({}));
    assert.equal(fromSingle, expectedFrom, `single mode: ${fromSingle} vs expected ${expectedFrom}`);
    const fromTwoRoot = await withRootsEnv({ PA_PROFILE_ROOT: P }, async () => captureFrom({}));
    assert.equal(
      fromTwoRoot,
      expectedFrom,
      `two-root mode moved the identity to the profile root: ${fromTwoRoot} vs ${expectedFrom}`,
    );
  });

  it('the repoRootFn seam still wins over the module default', async () => {
    const from = await captureFrom({ repoRootFn: async () => join(base, 'other-repo') });
    assert.equal(from, `${IDLE_GATE_BUS_FROM_PREFIX}@other-repo`, `seam ignored: ${from}`);
  });
});
