/**
 * jwt.ts tests (2026-09-22, jwt-session-auth WP-1): pure HS256 codec pins —
 * round-trip, hostile-input table, verify-order (signature before claims),
 * claim checks, exp leeway boundary, and the key-reference-injection immunity
 * (kid/jku/x5u/x5c parsed but never resolved). No env pin needed — this file
 * never calls identity.ts; secrets are literal.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { signJwt, verifyJwt } from '../jwt.js';

/** Craft a compact-JWS-shaped token from raw header/payload objects with an
 *  arbitrary (usually wrong) signature segment. */
function craft(header: object, payload: object, sig = 'AAAA'): string {
  const e = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
  return `${e(header)}.${e(payload)}.${sig}`;
}

const goodClaims = { iss: 'voice-inbox', sub: 't-1', iat: 1000, exp: 4600, jti: 'x' };

describe('jwt codec', () => {
  it('round-trip: signed claims verify and deep-equal', () => {
    const token = signJwt(
      { iss: 'voice-inbox', sub: 't-1', iat: 1000, exp: 4600, jti: 'x' },
      's'
    );
    assert.deepEqual(verifyJwt(token, 's', 2000), {
      iss: 'voice-inbox',
      sub: 't-1',
      iat: 1000,
      exp: 4600,
      jti: 'x',
    });
  });

  it('minted token is query-safe', () => {
    const token = signJwt(goodClaims, 's');
    assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.equal(encodeURIComponent(token), token);
  });

  it('exp boundary (leeway 60s)', () => {
    const t = signJwt({ iss: 'voice-inbox', sub: 't', iat: 0, exp: 1000 }, 's');
    assert.ok(verifyJwt(t, 's', 1060));
    assert.equal(verifyJwt(t, 's', 1061), undefined);
  });

  it('bad signature', () => {
    const token = signJwt(goodClaims, 's');
    // Flip the last signature char. 'A'->'B' alone can be a no-op (the two
    // trailing base64 pad bits are not decoded), so flip bit 4 of the
    // base64url index — that always changes a real signature bit.
    const last = token[token.length - 1];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const flipped = alphabet[(alphabet.indexOf(last) + 16) % 64];
    const tampered = token.slice(0, -1) + flipped;
    assert.equal(verifyJwt(tampered, 's', 2000), undefined);
  });

  it('wrong secret', () => {
    const token = signJwt(goodClaims, 's');
    assert.equal(verifyJwt(token, 'other', 2000), undefined);
  });

  it('payload tamper: claims are never trusted before the signature check', () => {
    const token = signJwt(goodClaims, 's');
    const sig = token.split('.')[2];
    // Swap in a correctly-encoded but forged payload, keep the real signature.
    const forged = craft({ alg: 'HS256', typ: 'JWT' }, { ...goodClaims, sub: 't-admin' }, sig);
    assert.equal(verifyJwt(forged, 's', 2000), undefined);
  });

  it('alg none', () => {
    const t = craft({ alg: 'none', typ: 'JWT' }, goodClaims);
    assert.equal(verifyJwt(t, 's', 2000), undefined);
  });

  it('wrong alg', () => {
    assert.equal(verifyJwt(craft({ alg: 'HS512', typ: 'JWT' }, goodClaims), 's', 2000), undefined);
    assert.equal(verifyJwt(craft({ alg: 'RS256' }, goodClaims), 's', 2000), undefined);
  });

  it('key-reference headers ignored: kid/jku/x5u/x5c change nothing', () => {
    // signJwt cannot inject headers (fixed header), so craft a header that
    // carries attacker key-references AND a CORRECT signature over it.
    const header = { alg: 'HS256', kid: '/etc/passwd', jku: 'https://evil', x5u: 'x', x5c: 'y' };
    const h = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
    const p = Buffer.from(JSON.stringify(goodClaims), 'utf8').toString('base64url');
    const sig = createHmac('sha256', 's').update(`${h}.${p}`).digest('base64url');
    const token = `${h}.${p}.${sig}`;
    assert.deepEqual(verifyJwt(token, 's', 2000), {
      iss: 'voice-inbox',
      sub: 't-1',
      iat: 1000,
      exp: 4600,
      jti: 'x',
    });
  });

  it('malformed segments', () => {
    const bad = ['a.b', 'a.b.c.d', 'a..c', '..', 'a!.b.c', 'a.b.c!', 'x', '', 'a.b.c ', ' a.b.c'];
    for (const t of bad) {
      assert.doesNotThrow(() => {
        assert.equal(verifyJwt(t, 's', 2000), undefined, t);
      });
    }
  });

  it('non-JSON segments', () => {
    const notJson = Buffer.from('not json').toString('base64url');
    // Non-JSON header: header parse guard fires before the signature compare.
    const badHeader = `${notJson}.${Buffer.from(JSON.stringify(goodClaims), 'utf8').toString('base64url')}.AAAA`;
    assert.equal(verifyJwt(badHeader, 's', 2000), undefined);
    // Non-JSON payload under a VALID signature: reaches the payload parse guard.
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
    const sig = createHmac('sha256', 's').update(`${h}.${notJson}`).digest('base64url');
    assert.equal(verifyJwt(`${h}.${notJson}.${sig}`, 's', 2000), undefined);
  });

  it('claim checks: every claim defect rejects under a valid signature', () => {
    const defects: Array<Record<string, unknown>> = [
      { ...goodClaims, iss: 'other' },
      { sub: 't-1', iat: 1000, exp: 4600 }, // missing iss
      { iss: 'voice-inbox', iat: 1000, exp: 4600 }, // missing sub
      { ...goodClaims, sub: '' },
      { ...goodClaims, sub: 5 },
      { ...goodClaims, iat: 'now' },
      { iss: 'voice-inbox', sub: 't-1', iat: 1000 }, // missing exp
      { ...goodClaims, exp: 'later' },
    ];
    for (const claims of defects) {
      const t = signJwt(claims, 's');
      assert.equal(verifyJwt(t, 's', 2000), undefined, JSON.stringify(claims));
    }
  });

  it('oversize', () => {
    assert.equal(verifyJwt('a'.repeat(8193), 's', 2000), undefined);
  });

  it('undefined/null-ish inputs never throw', () => {
    assert.doesNotThrow(() => {
      assert.equal(verifyJwt(undefined as unknown as string, 's', 0), undefined);
      assert.equal(verifyJwt(null as unknown as string, 's', 0), undefined);
    });
  });

  it('exp+leeway vs iat truncation: exactly exp+60 is still valid', () => {
    // Floor semantics: iat = floor(ms/1000) as identity.ts computes it, so a
    // mint at a fractional ms still lands on whole seconds. exp+60 (leeway)
    // is the last valid instant; exp+61 rejects.
    const createdMs = 1_758_000_000_500;
    const iat = Math.floor(createdMs / 1000);
    const exp = iat + 3600;
    const t = signJwt({ iss: 'voice-inbox', sub: 't', iat, exp }, 's');
    assert.ok(verifyJwt(t, 's', exp + 60));
    assert.equal(verifyJwt(t, 's', exp + 61), undefined);
  });
});
