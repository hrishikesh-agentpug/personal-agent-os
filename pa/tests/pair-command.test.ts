// W5 WP-1 gate G1.7 — `pa pair` subprocess on a temp PA_HOME (D8/§9).
//  * PA_OPERATOR_USER_ID=<id> (env or secrets.env) ⇒ exit 0 and stdout
//    matches /Pairing code: [A-Z2-9]{8}/; the entry stores the principal in
//    telegram_user_id and 0 in telegram_chat_id when no chat id resolves
//  * NEITHER source set ⇒ exit 2 with the principal error
//  * --ttl overrides the reply's expires-in minutes

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const PA_BIN = __dirname.includes('dist')
  ? join(__dirname, '..', 'bin', 'pa.js')
  : join(__dirname, '..', 'dist', 'bin', 'pa.js');

let tempHome = '';

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'pa-pair-cmd-'));
});

afterEach(() => {
  rmSync(tempHome, { recursive: true, force: true });
});

function runPair(args: string[] = [], extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Strip the principal + chat id so the parent session's deployment values
    // never leak into a temp-home assertion.
    if (v !== undefined && k !== 'NODE_TEST_CONTEXT' && k !== 'PA_OPERATOR_USER_ID' && k !== 'TELEGRAM_CHAT_ID') {
      env[k] = v;
    }
  }
  env['PA_HOME'] = tempHome;
  Object.assign(env, extraEnv);
  const res = spawnSync(process.execPath, [PA_BIN, 'pair', ...args], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('pa pair — G1.7', () => {
  it('PA_OPERATOR_USER_ID env ⇒ exit 0, code shape, entry stores principal + chat 0', () => {
    const r = runPair([], { PA_OPERATOR_USER_ID: 'pa-e2e' });
    assert.equal(r.status, 0, `expected exit 0: ${r.stderr}`);
    assert.match(r.stdout, /Pairing code: [A-Z2-9]{8}/);
    const file = JSON.parse(readFileSync(join(tempHome, 'voice-inbox', 'pairing-codes.json'), 'utf8'));
    assert.equal(file.length, 1);
    assert.equal(file[0].telegram_user_id, 'pa-e2e');
    assert.equal(file[0].telegram_chat_id, 0);
  });

  it('principal via secrets.env (env absent) ⇒ exit 0', () => {
    writeFileSync(join(tempHome, 'secrets.env'), 'PA_OPERATOR_USER_ID=from-secrets\n', 'utf8');
    const r = runPair();
    assert.equal(r.status, 0, `expected exit 0: ${r.stderr}`);
    assert.match(r.stdout, /Pairing code: [A-Z2-9]{8}/);
    const file = JSON.parse(readFileSync(join(tempHome, 'voice-inbox', 'pairing-codes.json'), 'utf8'));
    assert.equal(file[0].telegram_user_id, 'from-secrets');
  });

  it('a digit principal stores as a number (shape-stability for the exchange)', () => {
    const r = runPair([], { PA_OPERATOR_USER_ID: '424242' });
    assert.equal(r.status, 0);
    const file = JSON.parse(readFileSync(join(tempHome, 'voice-inbox', 'pairing-codes.json'), 'utf8'));
    assert.equal(file[0].telegram_user_id, 424242);
  });

  it('no env and no secrets ⇒ exit 2 + principal error', () => {
    const r = runPair();
    assert.equal(r.status, 2, `expected exit 2, got ${r.status}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr + r.stdout, /PA_OPERATOR_USER_ID not set/);
  });

  it('--ttl N is honored in the reply and the entry expiry', () => {
    const r = runPair(['--ttl', '3'], { PA_OPERATOR_USER_ID: 'pa-e2e' });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /expires in 3 minutes/);
    const file = JSON.parse(readFileSync(join(tempHome, 'voice-inbox', 'pairing-codes.json'), 'utf8'));
    const deltaMs = new Date(file[0].expires_at).getTime() - new Date(file[0].created_at).getTime();
    // expires_at = now2 + ttl, created_at = now1 - 1 s; the two now() calls
    // sit a few ms apart, so the delta is ttl+1 s plus a small skew.
    assert.ok(deltaMs >= (3 * 60 + 1) * 1000 && deltaMs < (3 * 60 + 1) * 1000 + 10_000, `ttl delta ${deltaMs}ms`);
  });

  it('--ttl garbage ⇒ exit 2 usage (never mints)', () => {
    const r = runPair(['--ttl', 'abc'], { PA_OPERATOR_USER_ID: 'pa-e2e' });
    assert.equal(r.status, 2);
    assert.equal(existsSync(join(tempHome, 'voice-inbox', 'pairing-codes.json')), false);
  });
});
