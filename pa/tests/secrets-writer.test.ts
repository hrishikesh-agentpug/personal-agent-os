/**
 * `secrets-writer.ts` tests (auth-broker Phase B relogin wave, 2026-09-23 spec
 * WP-2): the minimal parse-preserving `secrets.env` updater —
 * `setSecretValue(key, value, path)` replaces the FIRST `^KEY=` line in place
 * preserving every other byte, appends `KEY=value\n` at EOF when the key is
 * absent, treats a commented `# KEY=` line as NOT the live key, writes
 * atomically (per-pid tmp + rename, mirroring `atomicWriteSync`), and rejects
 * `\r`/`\n` in the value (a newline would inject extra lines). The value is
 * never logged.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { setSecretValue } from '../src/lib/auth/secrets-writer.js';
import { secretsPath } from '../src/paths.js';

let dir: string;
let file: string;

function body(): string {
  return readFileSync(file, 'utf8');
}

function liveKeyLines(key: string): number {
  return body()
    .split('\n')
    .filter((l) => new RegExp(`^${key}=`).test(l)).length;
}

describe('secrets-writer setSecretValue', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    file = join(dir, 'secrets.env');
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('replaces the FIRST ^KEY= line in place and preserves every other byte', async () => {
    const original =
      '# header comment\r\n' +
      'A_KEY=aaa\r\n' +
      'TARGET=old-value\r\n' +
      '# a comment mentioning TARGET=not-the-key\r\n' +
      'TARGET2=keepme\r\n' +
      '\r\n' +
      'Z_KEY=zzz\r\n';
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, original, { encoding: 'utf8' });

    setSecretValue('TARGET', 'new-value', file);

    const expected = original.replace('TARGET=old-value', 'TARGET=new-value');
    assert.equal(body(), expected); // byte-exact: CRLF endings, comments, order all preserved
    assert.equal(liveKeyLines('TARGET'), 1);
    assert.ok(body().includes('# a comment mentioning TARGET=not-the-key'));
  });

  it('appends KEY=value\\n at EOF when the key is absent (existing trailing newline)', async () => {
    const original = 'A_KEY=aaa\n';
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, original, 'utf8');

    setSecretValue('NEWKEY', 'v1', file);
    assert.equal(body(), 'A_KEY=aaa\nNEWKEY=v1\n');
  });

  it('appends after inserting a newline when the file lacks a trailing one', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, 'A_KEY=aaa', 'utf8'); // no trailing newline

    setSecretValue('NEWKEY', 'v1', file);
    assert.equal(body(), 'A_KEY=aaa\nNEWKEY=v1\n');
  });

  it('creates the file when absent', async () => {
    setSecretValue('FRESH', 'v0', file);
    assert.equal(body(), 'FRESH=v0\n');
  });

  it('a commented "# KEY=" line is NOT the live key — appends a live line, preserves the comment', async () => {
    const original = '# TARGET=commented-out\nA_KEY=aaa\n';
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, original, 'utf8');

    setSecretValue('TARGET', 'live', file);
    assert.ok(body().includes('# TARGET=commented-out')); // comment byte-preserved
    assert.equal(liveKeyLines('TARGET'), 1);
    assert.ok(body().includes('TARGET=live'));
    assert.equal(body(), '# TARGET=commented-out\nA_KEY=aaa\nTARGET=live\n');
  });

  it('rejects a value containing \\n or \\r and leaves the file unchanged', async () => {
    const original = 'A_KEY=aaa\n';
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, original, 'utf8');

    assert.throws(() => setSecretValue('A_KEY', 'x\nINJECTED=y', file));
    assert.throws(() => setSecretValue('A_KEY', 'x\ry', file));
    assert.equal(body(), original); // unchanged
  });

  it('rejects a key containing "=" or a newline', async () => {
    assert.throws(() => setSecretValue('BAD=KEY', 'v', file));
    assert.throws(() => setSecretValue('BAD\nKEY', 'v', file));
    assert.throws(() => setSecretValue('', 'v', file));
  });

  it('writes atomically — no duplicated live KEY= line after repeated sets, no tmp leftovers', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, 'A_KEY=aaa\n', 'utf8');

    for (let i = 0; i < 5; i++) {
      setSecretValue('TARGET', `v${i}`, file);
      assert.equal(liveKeyLines('TARGET'), 1, `after write ${i}`);
      // first write appends, later writes replace in place — never duplicates
    }
    assert.ok(body().includes('TARGET=v4'));
    assert.equal(
      readdirSync(dir).filter((n) => n.includes('.tmp')).length,
      0,
      'per-pid tmp file must be renamed away, never left behind'
    );
  });

  it('defaults to secretsPath() under PA_HOME', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(secretsPath(), 'A_KEY=aaa\n', 'utf8');
    setSecretValue('DEFAULTED', 'dv'); // no explicit path
    assert.equal(readFileSync(secretsPath(), 'utf8'), 'A_KEY=aaa\nDEFAULTED=dv\n');
    assert.ok(existsSync(secretsPath()));
  });
});
