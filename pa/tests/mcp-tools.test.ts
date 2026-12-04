/**
 * MCP tools tests — verifies tool definitions, schemas, and the CLI-spawn pattern.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'crypto';
import { join } from 'path';
import { mkdir, rm } from 'fs/promises';
import { tools, pa_ref_lookup, pa_claims, pa_maintenance_status, pa_costs, pa_slo_report, pa_recall, pa_claim, pa_release, _setClaimSpawnForTest, type PaSpawnResult } from '../mcp/tools.js';

describe('MCP tool definitions (Wave H WPH2)', () => {
  it('exports exactly thirteen tools (read tools + pa_claim/pa_release)', () => {
    assert.equal(tools.length, 13);
    const names = tools.map(t => t.name);
    assert.deepEqual(names.sort(), ['bus_inbox', 'bus_list', 'bus_send', 'bus_wait', 'bus_whoami', 'pa_claim', 'pa_claims', 'pa_costs', 'pa_maintenance_status', 'pa_recall', 'pa_ref_lookup', 'pa_release', 'pa_slo_report']);
  });

  it('every tool has name, description, inputSchema, and handler', () => {
    for (const tool of tools) {
      assert.equal(typeof tool.name, 'string', `${tool.name}: name`);
      assert.equal(typeof tool.description, 'string', `${tool.name}: description`);
      assert.equal(tool.inputSchema.type, 'object', `${tool.name}: schema type`);
      assert.equal(typeof tool.handler, 'function', `${tool.name}: handler`);
    }
  });

  it('pa_ref_lookup requires an id', () => {
    assert.ok(pa_ref_lookup.inputSchema.required.includes('id'));
    assert.ok(pa_ref_lookup.inputSchema.properties.id);
  });

  it('pa_costs accepts period and skill', () => {
    assert.ok(pa_costs.inputSchema.properties.period);
    assert.ok(pa_costs.inputSchema.properties.skill);
    assert.equal(pa_costs.inputSchema.properties.period.enum?.includes('week'), true);
  });

  it('pa_recall requires q', () => {
    assert.ok(pa_recall.inputSchema.required.includes('q'));
    assert.ok(pa_recall.inputSchema.properties.q);
  });

  it('pa_recall source enum includes decisions (AI-164)', () => {
    assert.ok(pa_recall.inputSchema.properties.source.enum.includes('decisions'));
  });

  it('pa_recall source enum includes profile (WP-8)', () => {
    assert.ok(pa_recall.inputSchema.properties.source.enum.includes('profile'));
  });

  it('pa_claim requires paths, session and note', () => {
    assert.deepEqual(pa_claim.inputSchema.required, ['paths', 'session', 'note']);
    assert.ok(pa_claim.inputSchema.properties.paths);
    assert.ok(pa_claim.inputSchema.properties.session);
    assert.ok(pa_claim.inputSchema.properties.note);
  });

  it('pa_release requires id', () => {
    assert.deepEqual(pa_release.inputSchema.required, ['id']);
    assert.ok(pa_release.inputSchema.properties.id);
  });

  it('no tool has a destructive verb in its name', () => {
    for (const tool of tools) {
      assert.ok(!/write|create|delete|update|push|commit|run/i.test(tool.name), `read-only: ${tool.name}`);
    }
  });
});

describe('MCP tool handlers (CLI spawn pattern)', () => {
  it('pa_claims returns text (spawns pa claims)', async () => {
    const out = await pa_claims.handler();
    assert.equal(typeof out, 'string');
    assert.ok(out.length > 0, 'some output returned');
  });

  it('pa_maintenance_status returns text (spawns pa maintenance status)', async () => {
    const out = await pa_maintenance_status.handler();
    assert.equal(typeof out, 'string');
    assert.ok(out.length > 0, 'some output returned');
  });

  // spawnPa returns the WHOLE spawned process's stdout, and pa's own info-level
  // logging (log.ts) writes human-readable lines to stdout too — e.g. an
  // "[INFO] [reservations] claim granted {...}" line ahead of the CLI's own
  // "Claimed r-…" line — so these assertions search rather than anchor at ^.
  it('pa_claim then pa_release round-trips through the real CLI', async () => {
    const session = `mcp-test-${randomBytes(4).toString('hex')}`;
    const claimPath = `scratch/mcp-roundtrip-${randomBytes(4).toString('hex')}.txt`;
    const claimOut = await pa_claim.handler({ paths: [claimPath], session, note: 'mcp-tools round-trip test' });
    assert.ok(/Claimed r-/.test(claimOut), `expected a "Claimed r-…" line, got ${JSON.stringify(claimOut)}`);
    const id = claimOut.match(/Claimed (r-[0-9a-f]+)/)?.[1];
    assert.ok(id, `expected to parse a reservation id from ${JSON.stringify(claimOut)}`);
    const releaseOut = await pa_release.handler({ id: id!, session });
    assert.ok(/Released /.test(releaseOut), `expected a "Released …" line, got ${JSON.stringify(releaseOut)}`);
  });

  it('a conflicting pa_claim returns "Claim conflict (exit 1):" text instead of throwing', async () => {
    const claimPath = `scratch/mcp-conflict-${randomBytes(4).toString('hex')}.txt`;
    const firstSession = `mcp-test-a-${randomBytes(4).toString('hex')}`;
    const secondSession = `mcp-test-b-${randomBytes(4).toString('hex')}`;
    const firstOut = await pa_claim.handler({ paths: [claimPath], session: firstSession, note: 'first claim' });
    assert.ok(/Claimed r-/.test(firstOut), `expected a "Claimed r-…" line, got ${JSON.stringify(firstOut)}`);
    const id = firstOut.match(/Claimed (r-[0-9a-f]+)/)?.[1];
    try {
      const conflictOut = await pa_claim.handler({ paths: [claimPath], session: secondSession, note: 'second claim' });
      assert.ok(
        conflictOut.startsWith('Claim conflict (exit 1):'),
        `expected a "Claim conflict (exit 1):" text, got ${JSON.stringify(conflictOut)}`
      );
    } finally {
      await pa_release.handler({ id: id!, session: firstSession });
    }
  });
});

describe('MCP claim/release error surfacing (backlog P3, 2026-10-16)', () => {
  afterEach(() => { _setClaimSpawnForTest(null); });

  /** Canned `pa claims` listing with one active row for session `shim-test`. */
  const listingWith = (row: string): string => [
    'Active reservations:',
    `  ${row}`,
    '',
    'Planned (declared intent — does not block):',
    '  (none)',
  ].join('\n');

  const ok = (stdout: string): PaSpawnResult => ({ ok: true, stdout });
  const cliFail = (over: Partial<Extract<PaSpawnResult, { ok: false }>> = {}): PaSpawnResult => ({
    ok: false, killed: true, signal: 'SIGTERM', stdout: '', stderr: '',
    message: 'Command failed: node pa.js claim …', ...over,
  });

  it('pa_claim reports VERIFIED SUCCESS when the CLI dies after the claim landed', async () => {
    const seen: string[][] = [];
    _setClaimSpawnForTest(async (cliArgs) => {
      seen.push(cliArgs);
      if (cliArgs[0] === 'claims') {
        return ok(listingWith('  r-deadbeef  pa/src/foo.ts  session=shim-test  bus=x  note="n"  expires=soon'));
      }
      return cliFail(); // e.g. wrapper timeout kill — claim wrote, wrapper saw the kill
    });
    const out = await pa_claim.handler({ paths: ['pa/src/foo.ts'], session: 'shim-test', note: 'n' });
    assert.ok(seen.some(a => a[0] === 'claims'), 'failure path must re-read pa claims before reporting failure');
    assert.match(out, /Claimed r-deadbeef/, `expected verified-success line, got ${JSON.stringify(out)}`);
    assert.match(out, /verified in pa claims/, 'must state the verification');
    assert.match(out, /killed \(signal SIGTERM\)/, 'CLI failure detail must be surfaced, not a bare Command failed');
  });

  it('pa_claim reports VERIFIED-ABSENT failure (with exit detail) when the claim never landed', async () => {
    _setClaimSpawnForTest(async (cliArgs) => {
      if (cliArgs[0] === 'claims') {
        return ok(listingWith('  r-cafe0001  other/path  session=other-session  bus=x  note="n"  expires=soon'));
      }
      return cliFail({ code: 2, killed: false, signal: null, stderr: 'claim: boom after write attempt' });
    });
    const out = await pa_claim.handler({ paths: ['pa/src/foo.ts'], session: 'shim-test', note: 'n' });
    assert.match(out, /Claim failed, verified absent in pa claims/, `got ${JSON.stringify(out)}`);
    assert.match(out, /exit code 2/, 'exit code must be surfaced');
    assert.match(out, /boom after write attempt/, 'stderr must be surfaced');
  });

  it('pa_claim reports unverifiable state when the re-read itself fails', async () => {
    _setClaimSpawnForTest(async (cliArgs) => {
      if (cliArgs[0] === 'claims') return cliFail({ code: undefined, killed: false, signal: null, message: 'spawn ENOENT' });
      return cliFail({ code: 2, killed: false, signal: null, stderr: 'claim: boom' });
    });
    const out = await pa_claim.handler({ paths: ['pa/src/foo.ts'], session: 'shim-test', note: 'n' });
    assert.match(out, /Claim failed AND state could not be verified/, `got ${JSON.stringify(out)}`);
  });

  it('pa_release reports VERIFIED release when the CLI dies after the release landed', async () => {
    _setClaimSpawnForTest(async (cliArgs) => {
      if (cliArgs[0] === 'claims') {
        // Listing WITHOUT the released id — authoritative state says it is gone.
        return ok(listingWith('  r-cafe0001  other/path  session=other-session  bus=x  note="n"  expires=soon'));
      }
      return cliFail(); // killed mid-flight; the release write had already landed
    });
    const out = await pa_release.handler({ id: 'r-deadbeef', session: 'shim-test' });
    assert.match(out, /Released r-deadbeef/, `expected verified-release line, got ${JSON.stringify(out)}`);
    assert.match(out, /verified absent in pa claims/, 'must state the verification');
  });

  it('pa_release reports failure when the CLI dies and the reservation is STILL active', async () => {
    _setClaimSpawnForTest(async (cliArgs) => {
      if (cliArgs[0] === 'claims') {
        return ok(listingWith('  r-deadbeef  pa/src/foo.ts  session=shim-test  bus=x  note="n"  expires=soon'));
      }
      return cliFail({ code: 2, killed: false, signal: null, stderr: 'release: disk full' });
    });
    const out = await pa_release.handler({ id: 'r-deadbeef', session: 'shim-test' });
    assert.match(out, /Release failed — r-deadbeef still active in pa claims/, `got ${JSON.stringify(out)}`);
    assert.match(out, /exit code 2/, 'exit code must be surfaced');
    assert.match(out, /disk full/, 'stderr must be surfaced');
  });

  it('exit-1 conflict and exit-3 refusal keep their fast paths (no state re-read)', async () => {
    const calls: string[][] = [];
    _setClaimSpawnForTest(async (cliArgs) => {
      calls.push(cliArgs);
      if (cliArgs[0] === 'claim') return cliFail({ code: 1, killed: false, signal: null, stdout: 'Claim conflict: held by x', stderr: '' });
      if (cliArgs[0] === 'release') return cliFail({ code: 3, killed: false, signal: null, stdout: '', stderr: 'release refused: wrong session' });
      return ok('');
    });
    const conflict = await pa_claim.handler({ paths: ['p'], session: 's', note: 'n' });
    assert.match(conflict, /^Claim conflict \(exit 1\):/);
    const refused = await pa_release.handler({ id: 'r-x', session: 'wrong' });
    assert.match(refused, /^Release refused \(exit 3\):/);
    assert.equal(calls.filter(c => c[0] === 'claims').length, 0, 'deliberate CLI verdicts must not trigger a state re-read');
  });
});

