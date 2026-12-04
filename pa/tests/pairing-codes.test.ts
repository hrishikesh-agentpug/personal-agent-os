// W5 WP-1 gate G1.2 — the shared pairing lib (D8).
//  * minted code matches /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/
//  * append→read round-trip preserves entry fields byte-exact
//  * two CONCURRENT appends (spawned child processes) both land — the
//    <file>.lock works; a lock-free regression silently drops one
//  * corrupt file ⇒ strict-parse throw, file untouched
// WP-1.1 (verifier F1): removePairingCode — the consume-side locked remove.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  appendPairingCode,
  mintPairingCode,
  pairingCodesPath,
  readPairingCodesStrict,
  removePairingCode,
  resolveOperatorPrincipal,
  resolvePairingTtlMinutes,
  PAIRING_CODE_CHARSET,
  PAIRING_CODE_LENGTH,
} from '../src/lib/pairing-codes.js';
import { createTempPaHome, cleanup, createTempSecrets } from './helpers.js';

const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

function freshDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('mintPairingCode', () => {
  it('mints 8-char codes from the unambiguous charset', () => {
    for (let i = 0; i < 200; i++) {
      const code = mintPairingCode();
      assert.equal(code.length, PAIRING_CODE_LENGTH);
      assert.match(code, CODE_RE);
      for (const ch of code) assert.ok(PAIRING_CODE_CHARSET.includes(ch));
    }
  });
});

describe('appendPairingCode', () => {
  it('round-trips an appended entry byte-exact and keeps the canonical field order', () => {
    const dir = freshDir('pa-pair-');
    try {
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      const nowMs = 1_760_000_000_000;
      const entry = appendPairingCode({
        principal: 424242,
        chatId: -1001234567890,
        firstName: 'Op',
        ttlMinutes: 10,
        pairingPath,
        now: () => nowMs,
      });
      assert.match(entry.code, CODE_RE);
      assert.equal(entry.created_at, new Date(nowMs - 1000).toISOString(), 'created_at backdated 1s');
      assert.equal(entry.expires_at, new Date(nowMs + 10 * 60_000).toISOString());

      const parsed = JSON.parse(readFileSync(pairingPath, 'utf8'));
      assert.ok(Array.isArray(parsed), 'pairing-codes.json stays a bare JSON array');
      assert.equal(parsed.length, 1);
      assert.deepEqual(Object.keys(parsed[0]), [
        'code', 'telegram_user_id', 'telegram_chat_id', 'first_name', 'created_at', 'expires_at',
      ]);
      assert.equal(parsed[0].telegram_user_id, 424242);
      assert.equal(parsed[0].telegram_chat_id, -1001234567890);
      assert.equal(parsed[0].first_name, 'Op');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('two concurrent spawned appends both land (the lock serializes)', async () => {
    const dir = freshDir('pa-pair-');
    try {
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      // Resolves whether this test runs compiled (dist/tests) or from source:
      // dist/tests → ../src/lib; source tests/ → ../dist/src/lib.
      const libPath = join(
        __dirname.includes('dist') ? join(__dirname, '..', 'src') : join(__dirname, '..', 'dist', 'src'),
        'lib',
        'pairing-codes.js',
      );
      const script =
        `const {appendPairingCode} = require(${JSON.stringify(libPath)});` +
        `const e = appendPairingCode({principal: ${'1'.repeat(6)}, chatId: 0, ttlMinutes: 5, pairingPath: ${JSON.stringify(pairingPath)}});` +
        `process.stdout.write(e.code);`;
      // GENUINELY concurrent: spawn (async) both children at once — a
      // spawnSync pair runs sequentially, which passes even if the lock is
      // missing (verifier fix 2026-09-27: sequential appends cannot witness
      // serialization).
      const children = [0, 1].map(
        () =>
          new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
            const c = spawn(process.execPath, ['-e', script], { windowsHide: true });
            let stdout = '';
            let stderr = '';
            c.stdout?.on('data', (d) => (stdout += d));
            c.stderr?.on('data', (d) => (stderr += d));
            c.on('error', reject);
            c.on('close', (status) => resolve({ status, stdout, stderr }));
          }),
      );
      const results = await Promise.all(children);
      for (const c of results) {
        assert.equal(c.status, 0, `child failed: ${c.stderr}`);
        assert.match(c.stdout, CODE_RE);
      }
      const parsed = JSON.parse(readFileSync(pairingPath, 'utf8'));
      assert.equal(parsed.length, 2, 'a lock-free regression silently drops one append');
      assert.notEqual(parsed[0].code, parsed[1].code);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a corrupt file throws under strict-parse and is left untouched', () => {
    const dir = freshDir('pa-pair-');
    try {
      mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      const corrupt = '[{"code":"AAAAAAAA" , broken';
      writeFileSync(pairingPath, corrupt, 'utf8');
      assert.throws(
        () => appendPairingCode({ principal: 1, chatId: 0, pairingPath }),
        /malformed inside append/,
      );
      assert.equal(readFileSync(pairingPath, 'utf8'), corrupt, 'the corrupt file must be untouched');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a non-array JSON value throws (object is not a pairing array)', () => {
    const dir = freshDir('pa-pair-');
    try {
      mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      writeFileSync(pairingPath, '{"not":"an array"}', 'utf8');
      assert.throws(
        () => appendPairingCode({ principal: 1, chatId: 0, pairingPath }),
        /expected a JSON array/,
      );
      assert.equal(readFileSync(pairingPath, 'utf8'), '{"not":"an array"}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('removePairingCode (WP-1.1 — the consume-side locked remove)', () => {
  function seed(pairingPath: string, codes: string[]): void {
    mkdirSync(join(pairingPath, '..'), { recursive: true });
    writeFileSync(
      pairingPath,
      `${JSON.stringify(
        codes.map((code) => ({
          code,
          telegram_user_id: 1,
          telegram_chat_id: 0,
          first_name: null,
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2027-01-01T00:00:00.000Z',
        })),
        null,
        2,
      )}\n`,
      'utf8',
    );
  }

  it('removes matching entries inside the lock and leaves the rest in order', () => {
    const dir = freshDir('pa-pair-');
    try {
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      seed(pairingPath, ['KEEP1111', 'GONE2222', 'KEEP3333', 'GONE2222']);
      const removed = removePairingCode({
        pairingPath,
        remove: (e) => (e as { code?: unknown }).code === 'GONE2222',
      });
      assert.equal(removed, 2, 'every matching entry goes — duplicates included');
      const parsed = JSON.parse(readFileSync(pairingPath, 'utf8')) as { code: string }[];
      assert.deepEqual(parsed.map((e) => e.code), ['KEEP1111', 'KEEP3333']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a no-match remove returns 0 and leaves the file BYTE-IDENTICAL (no pointless rewrite)', () => {
    const dir = freshDir('pa-pair-');
    try {
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      seed(pairingPath, ['KEEP1111']);
      const before = readFileSync(pairingPath, 'utf8');
      assert.equal(removePairingCode({ pairingPath, remove: () => false }), 0);
      assert.equal(readFileSync(pairingPath, 'utf8'), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a corrupt file throws under strict-parse and is left untouched', () => {
    const dir = freshDir('pa-pair-');
    try {
      mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      const corrupt = '[{"code":"AAAAAAAA" , broken';
      writeFileSync(pairingPath, corrupt, 'utf8');
      assert.throws(
        () => removePairingCode({ pairingPath, remove: () => true }),
        /malformed inside remove/,
      );
      assert.equal(readFileSync(pairingPath, 'utf8'), corrupt, 'the corrupt file must be untouched');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the remove waits on a foreign <file>.lock hold — lock-usage witness', async () => {
    // Mirrors voice-inbox-bridge-pair.test.ts's append witness: a spawned
    // child holds <pairingPath>.lock ~1.5 s; a lock-scoped remove must WAIT
    // out the hold, a lock-free regression answers instantly.
    const dir = freshDir('pa-pair-');
    try {
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      seed(pairingPath, ['GONE2222', 'KEEP1111']);
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const lf = require(${JSON.stringify(require.resolve('proper-lockfile'))});` +
            `lf.lockSync(${JSON.stringify(pairingPath)}, {stale: 30000, realpath: false});` +
            `setTimeout(() => { try { lf.unlockSync(${JSON.stringify(pairingPath)}, {realpath:false}); } catch {} process.exit(0); }, 1500);`,
        ],
        { windowsHide: true },
      );
      const childExited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const lockDir = `${pairingPath}.lock`;
      const lockWaitStart = Date.now();
      while (!existsSync(lockDir)) {
        if (Date.now() - lockWaitStart > 15_000) {
          assert.fail(`child never acquired ${lockDir} within 15 s — the witness cannot discriminate`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      const started = Date.now();
      const removed = removePairingCode({
        pairingPath,
        remove: (e) => (e as { code?: unknown }).code === 'GONE2222',
      });
      const elapsed = Date.now() - started;
      assert.equal(removed, 1);
      assert.ok(
        elapsed >= 500,
        `remove landed in ${elapsed}ms despite a held ${lockDir} — the lib's lock is not in the remove path`,
      );
      const parsed = JSON.parse(readFileSync(pairingPath, 'utf8')) as { code: string }[];
      assert.deepEqual(parsed.map((e) => e.code), ['KEEP1111']);
      await childExited;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('readPairingCodesStrict: absent ⇒ [], corrupt ⇒ throw, non-array ⇒ throw', () => {
    const dir = freshDir('pa-pair-');
    try {
      const pairingPath = join(dir, 'voice-inbox', 'pairing-codes.json');
      assert.deepEqual(readPairingCodesStrict(pairingPath), [], 'absent reads as []');
      mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
      writeFileSync(pairingPath, '[1,2]', 'utf8');
      assert.deepEqual(readPairingCodesStrict(pairingPath), [1, 2]);
      writeFileSync(pairingPath, '{broken', 'utf8');
      assert.throws(() => readPairingCodesStrict(pairingPath), /malformed inside read/);
      writeFileSync(pairingPath, '42', 'utf8');
      assert.throws(() => readPairingCodesStrict(pairingPath), /expected a JSON array/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveOperatorPrincipal', () => {
  it('env var wins over secrets.env', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempSecrets(dir, 'PA_OPERATOR_USER_ID=from-secrets\n');
      process.env.PA_OPERATOR_USER_ID = 'from-env';
      assert.equal(resolveOperatorPrincipal(), 'from-env');
    } finally {
      delete process.env.PA_OPERATOR_USER_ID;
      await cleanup(dir);
    }
  });

  it('falls back to secrets.env, then null when neither is set', async () => {
    const dir = await createTempPaHome();
    try {
      delete process.env.PA_OPERATOR_USER_ID;
      await createTempSecrets(dir, 'PA_OPERATOR_USER_ID=from-secrets\n');
      assert.equal(resolveOperatorPrincipal(), 'from-secrets');
      await createTempSecrets(dir, 'OTHER_KEY=x\n');
      assert.equal(resolveOperatorPrincipal(), null);
    } finally {
      await cleanup(dir);
    }
  });

  it('whitespace-only values resolve to null', async () => {
    const dir = await createTempPaHome();
    try {
      await createTempSecrets(dir, 'PA_OPERATOR_USER_ID=   \n');
      process.env.PA_OPERATOR_USER_ID = '  ';
      assert.equal(resolveOperatorPrincipal(), null);
    } finally {
      delete process.env.PA_OPERATOR_USER_ID;
      await cleanup(dir);
    }
  });
});

describe('resolvePairingTtlMinutes', () => {
  it('reads voice_inbox.pairing_ttl_minutes and defaults to 10', () => {
    const dir = freshDir('pa-pair-');
    try {
      const cfg = join(dir, 'config.yaml');
      writeFileSync(cfg, 'voice_inbox:\n  pairing_ttl_minutes: 3\n', 'utf8');
      assert.equal(resolvePairingTtlMinutes(cfg), 3);
      writeFileSync(cfg, 'voice_inbox:\n  inbox_topic: "0_0"\n', 'utf8');
      assert.equal(resolvePairingTtlMinutes(cfg), 10);
      writeFileSync(cfg, 'voice_inbox:\n  pairing_ttl_minutes: -4\n', 'utf8');
      assert.equal(resolvePairingTtlMinutes(cfg), 10);
      assert.equal(resolvePairingTtlMinutes(join(dir, 'absent.yaml')), 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('pairingCodesPath', () => {
  it('defaults under PA_HOME/voice-inbox', async () => {
    const dir = await createTempPaHome();
    try {
      assert.equal(pairingCodesPath(), join(dir, 'voice-inbox', 'pairing-codes.json'));
    } finally {
      await cleanup(dir);
    }
  });
});
