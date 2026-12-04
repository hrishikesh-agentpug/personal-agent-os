import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';
import { gitGuardCommand } from '../src/commands/git-guard.js';
import { reservationsPath } from '../src/lib/reservations.js';

let tempDir: string;

// Resolves correctly whether running compiled in pa/dist/tests or source in pa/tests.
const repoRoot = join(__dirname.includes('dist') ? join(__dirname, '..', '..', '..') : join(__dirname, '..', '..'));

/** Capture ONLY stdout (the JSON contract is a stdout contract; the guard's
 *  warn/error log lines go to stderr and must stay there). */
function captureStdout(): { text: string[]; restore: () => void } {
  const text: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = ((chunk: any, ...rest: any[]) => { text.push(String(chunk)); return true; }) as any;
  return { text, restore: () => { (process.stdout as any).write = orig; } };
}

function futureIso(): string {
  return new Date(Date.now() + 30 * 60 * 1000).toISOString();
}

function pastIso(): string {
  return new Date(Date.now() - 60 * 1000).toISOString();
}

describe('pa git-guard --json', () => {
  beforeEach(async () => {
    tempDir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(tempDir);
  });

  it('--json prints exactly one JSON object with allowed/reason and claimBlocks on a refusal; no prose (witness: prose on stdout breaks the skill\'s JSON.parse)', async () => {
    await createTempConfig(tempDir, []);
    // A foreign ACTIVE reservation on docs/claimed.md in the redirected store.
    await writeFile(reservationsPath(), JSON.stringify({
      reservations: [{
        id: 'r-jsontest1',
        paths: ['docs/claimed.md'],
        session: 'other-session',
        note: 'foreign work in progress',
        claimedAt: pastIso(),
        expiresAt: futureIso(),
      }],
    }), 'utf8');

    const cap = captureStdout();
    let code: number;
    try {
      code = await gitGuardCommand([repoRoot, '--path', 'docs/claimed.md', '--json']);
    } finally {
      cap.restore();
    }

    assert.strictEqual(code, 1, 'a claims-gate refusal still exits 1');
    const stdout = cap.text.join('');
    const parsed = JSON.parse(stdout.trim()); // throws if ANY prose preceded the object
    assert.strictEqual(parsed.allowed, false);
    assert.ok(typeof parsed.reason === 'string' && parsed.reason.includes('other-session'), `reason: ${parsed.reason}`);
    assert.ok(Array.isArray(parsed.claimBlocks) && parsed.claimBlocks.length === 1, 'claimBlocks present on a refusal');
    assert.strictEqual(parsed.claimBlocks[0].path, 'docs/claimed.md');
    assert.strictEqual(parsed.claimBlocks[0].reservation.session, 'other-session');
    assert.ok(typeof parsed.claimBlocks[0].reservation.id === 'string');
    assert.ok(typeof parsed.claimBlocks[0].reservation.expiresAt === 'string');
    assert.ok(!stdout.includes('git-guard:'), 'no prose prefix may touch stdout');
  });

  it('--json allowed output omits claimBlocks; exit codes unchanged; prose output byte-unchanged without the flag', async () => {
    await createTempConfig(tempDir, []);
    // Foreign claim exists but covers a DIFFERENT path — the guard allows.
    await writeFile(reservationsPath(), JSON.stringify({
      reservations: [{
        id: 'r-jsontest2',
        paths: ['docs/other.md'],
        session: 'other-session',
        note: 'unrelated',
        claimedAt: pastIso(),
        expiresAt: futureIso(),
      }],
    }), 'utf8');

    // --json allowed: claimBlocks OMITTED (not undefined), exit 0.
    {
      const cap = captureStdout();
      let code: number;
      try {
        code = await gitGuardCommand([repoRoot, '--path', 'pa/src/x.ts', '--json']);
      } finally {
        cap.restore();
      }
      assert.strictEqual(code, 0);
      const stdout = cap.text.join('');
      const parsed = JSON.parse(stdout.trim());
      assert.strictEqual(parsed.allowed, true);
      assert.ok(typeof parsed.reason === 'string');
      assert.strictEqual(parsed.claimBlocks, undefined);
      assert.ok(!('claimBlocks' in parsed), 'claimBlocks key must be OMITTED when absent, not null');
    }

    // Prose path without the flag: byte-unchanged house format, NOT json.
    {
      const cap = captureStdout();
      let code: number;
      try {
        code = await gitGuardCommand([repoRoot, '--path', 'pa/src/x.ts']);
      } finally {
        cap.restore();
      }
      assert.strictEqual(code, 0);
      const stdout = cap.text.join('');
      assert.ok(stdout.startsWith('git-guard: ALLOWED — '), `prose output must keep its house format: ${stdout}`);
      assert.throws(() => JSON.parse(stdout.trim()), 'prose output is not JSON');
    }
  });
});
