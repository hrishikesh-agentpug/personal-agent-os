/**
 * Settings → TOTP login codes (2026-11-11, voice task vi-d4dfcf7ed163).
 *
 * The live read model behind `GET /api/v1/settings/totp`: for every vault
 * entry that carries a `totp_secret` field, compute the current 6-digit
 * RFC 6238 code and how long it stays valid.
 *
 * Contract:
 *  - Secrets are read exclusively through `settings-passwords.ts` (its vault
 *    CLI runner — never re-implemented here). A secret lives only in a local
 *    variable for the duration of one computation.
 *  - This module caches ONLY derived codes, keyed by 30 s window — never
 *    secrets — so a ~5 s client poll spawns the vault CLI at most once per
 *    window per account.
 *  - Nothing logs a value.
 *  - There is deliberately NO audit line: the client polls every ~5 s, an
 *    audit per read would flood the log, and a 30 s code is not a secret
 *    reveal.
 */

import { createHmac } from 'node:crypto';
import { listPasswords, revealPassword } from './settings-passwords.js';

export const TOTP_STEP_MS = 30_000;

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * RFC 6238 / RFC 4226, SHA-1, 6 digits. `secretB32` is base32 (A-Z2-7, `=`
 * padding tolerated); `nowMs` is a wall-clock millisecond timestamp.
 */
export function computeTotp(secretB32: string, nowMs: number): string {
  const cleaned = secretB32
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase()
    .replace(/=/g, '');
  for (const ch of cleaned) {
    if (!B32_ALPHABET.includes(ch)) throw new Error('invalid base32 character');
  }
  const padded = cleaned + '='.repeat((8 - (cleaned.length % 8)) % 8);
  const keyBytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of padded) {
    if (ch === '=') break;
    value = (value << 5) | B32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      keyBytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const key = Buffer.from(keyBytes);
  if (key.length < 16) throw new Error('totp secret shorter than 16 bytes');
  const counter = Math.floor(nowMs / 30_000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', key).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin =
    ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

export interface TotpAccount {
  service: string;
  username: string;
  code: string;
  seconds_remaining: number;
}

export type TotpSnapshot = { ok: true; accounts: TotpAccount[] } | { ok: false };

/** Derived codes only — keyed by 30 s window. A secret is never stored here. */
const codeCache = new Map<string, { window: number; code: string }>();

export function resetTotpCodeCacheForTests(): void {
  codeCache.clear();
}

export async function totpSnapshot(opts?: { nowMs?: number }): Promise<TotpSnapshot> {
  const nowMs = opts?.nowMs ?? Date.now();
  const window = Math.floor(nowMs / 30_000);
  const listed = await listPasswords();
  if (!listed.ok) return { ok: false };
  const candidates = listed.entries.filter((e) => e.fields.includes('totp_secret'));
  const accounts: TotpAccount[] = [];
  for (const entry of candidates) {
    const cached = codeCache.get(entry.service);
    let code: string | null = cached && cached.window === window ? cached.code : null;
    if (code === null) {
      const revealed = await revealPassword(entry.service);
      if (revealed.ok) {
        const secret = revealed.reveal.fields['totp_secret'];
        if (typeof secret === 'string') {
          try {
            code = computeTotp(secret, nowMs);
            codeCache.set(entry.service, { window, code });
          } catch {
            code = null;
          }
        }
      }
    }
    if (code === null) continue; // one bad account never fails the snapshot
    accounts.push({
      service: entry.service,
      username: entry.username,
      code,
      seconds_remaining: Math.max(1, Math.ceil((30_000 - (nowMs % 30_000)) / 1000)),
    });
  }
  for (const service of [...codeCache.keys()]) {
    if (!candidates.some((c) => c.service === service)) codeCache.delete(service);
  }
  accounts.sort((a, b) => a.service.localeCompare(b.service));
  return { ok: true, accounts };
}
