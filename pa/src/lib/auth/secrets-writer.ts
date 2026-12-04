/**
 * The minimal parse-preserving `secrets.env` updater the auth-broker doc
 * names as a Phase-A gap (Phase B relogin wave, 2026-09-23 spec WP-2). This
 * is an INTERNAL function — the `pa secrets set` CLI is a separate tracked
 * item; the relogin driver's `token-env` flow is the first consumer.
 *
 * Contract:
 *  - Replace the FIRST `^KEY=` line in place, preserving every other byte
 *    (comments, ordering, other keys, line endings).
 *  - Append `KEY=value\n` at EOF when the key is absent (inserting a newline
 *    first when the file does not end with one).
 *  - A commented `# KEY=` line is NOT the live key — a fresh live line is
 *    appended and the comment is preserved byte-for-byte.
 *  - Atomic: per-pid tmp + rename, mirroring `atomicWriteSync`'s mode-0600
 *    shape (a fixed `.tmp` sibling would collide across processes).
 *  - Rejects `\r`/`\n` in the value — a newline would inject extra lines
 *    (exit-style throw). Also rejects keys containing `=`/newline/empty —
 *    they could not parse back as the same key.
 *  - The value is NEVER logged and never appears in an error message.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { secretsPath } from '../../paths.js';

export function setSecretValue(key: string, value: string, path: string = secretsPath()): void {
  if (!key || /[=\r\n]/.test(key) || key !== key.trim()) {
    throw new Error('setSecretValue: invalid key (empty, whitespace-padded, or contains "=" / newline)');
  }
  if (/[\r\n]/.test(value)) {
    throw new Error('setSecretValue: value must not contain a newline'); // never echoes the value
  }

  let body = '';
  try {
    body = readFileSync(path, 'utf8');
  } catch {
    // missing file → treated as empty; the append branch creates it
  }

  // `m` anchors ^ at every line start; `.` never crosses \n, so `$` after
  // `.*` lands at end-of-line (before \r\n or \n). First occurrence only —
  // `replace` without /g.
  const liveLine = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=.*$`, 'm');
  if (liveLine.test(body)) {
    body = body.replace(liveLine, `${key}=${value}`);
  } else {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n';
    body += `${key}=${value}\n`;
  }

  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}
