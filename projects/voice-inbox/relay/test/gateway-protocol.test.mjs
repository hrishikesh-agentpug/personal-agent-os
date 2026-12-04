// Gateway protocol codec tests (node:test, plain .mjs — no build step).
//
// Machine rule (§ Node tests, ~/.claude/machine-notes.md): a test file can
// pass as a dark file-shell with zero registered suites — every suite below
// is a real describe/test registration. Scope: the pure codec only — real
// crypto keys are generated here with Web Crypto (EC P-256 for passes, RSA
// for Google-like id tokens); node APIs appear only as ORACLES (createHash
// for the nonce, readFileSync for the purity pin), never as production
// paths. The production module must stay loadable in workerd: no Buffer,
// no node: imports, no require.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  GATEWAY_PROTOCOL_VERSION,
  PASS_ALG,
  PASS_TYP,
  PASS_LIFETIME_S,
  PASS_MAX_LIFETIME_S,
  CLOCK_SKEW_S,
  GOOGLE_TOKEN_MAX_AGE_S,
  PASS_FRAGMENT_KEY,
  INSTANCE_ID_RE,
  ENROL_SECRET_KEY,
  START_PATH,
  CALLBACK_PATH,
  APP_RETURN_PATH,
  APP_REDEEM_PATH,
  DIRECTORY_PATH,
  DESCRIPTOR_VERSION,
  DIRECTORY_VERSION,
  ORIGIN_HELP,
  START_PARAMS,
  REDEEM_FIELDS,
  descriptorPath,
  passFragment,
  normalizeOrigin,
  b64urlEncode,
  b64urlDecode,
  sha256B64url,
  googleNonceFor,
  newJti,
  signPass,
  parsePass,
  verifyPassSignature,
  checkPassClaims,
  decodeJwtPayload,
  verifyGoogleIdTokenSignature,
  isLowercaseEmail,
  validateDescriptor,
  directoryFor,
} from '../gateway-protocol.js';

const te = new TextEncoder();
const td = new TextDecoder();
const NOW = 1_800_000_000;
const JTI = 'jti-abc123def456'; // 16 chars, matches /^[A-Za-z0-9_-]{16,64}$/
const GMAIL = 'user4@example.com';
const EXAMPLETERM8 = 'user5@example.com';
const WORKOP = 'user6@example.com';

// --- key material (Web Crypto only; exported JWKs feed the module) ---

const ecKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const ecWrong = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const K1 = { ...await crypto.subtle.exportKey('jwk', ecKeys.publicKey), kid: 'k1', alg: PASS_ALG };
const K_WRONG = { ...await crypto.subtle.exportKey('jwk', ecWrong.publicKey), kid: 'kw', alg: PASS_ALG };
const rsaKeys = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const G1 = { ...await crypto.subtle.exportKey('jwk', rsaKeys.publicKey), kid: 'g1', alg: 'RS256', use: 'sig' };

// Google-like id token: b64url(header).b64url(payload), RSA RS256-signed.
async function makeIdToken(payload, { key = rsaKeys.privateKey, header = { alg: 'RS256', kid: 'g1', typ: 'JWT' } } = {}) {
  const signingInput = b64urlEncode(te.encode(JSON.stringify(header))) + '.' + b64urlEncode(te.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, te.encode(signingInput));
  return signingInput + '.' + b64urlEncode(new Uint8Array(sig));
}

async function makePass(overrides = {}) {
  return signPass({
    privateKey: ecKeys.privateKey,
    kid: 'k1',
    iss: 'https://gw.example',
    aud: 'personal-pc',
    jti: JTI,
    idt: 'IDT',
    iatSec: NOW,
    ...overrides,
  });
}

function claimsPayload(overrides = {}) {
  return {
    iss: 'https://gw.example',
    aud: 'personal-pc',
    iat: NOW,
    exp: NOW + 120,
    jti: JTI,
    idt: 'IDT',
    ...overrides,
  };
}

// D3 world: Personal grants gmail (operator) + exampleterm8 (member);
// Work grants workop (operator). Descriptors carry NO owner key.
function personalDesc() {
  return {
    v: 1,
    instance_id: 'personal-pc',
    label: 'Personal',
    direct_origin: 'https://pc.tailnet.ts.net',
    relay_origin: 'https://relay.example.workers.dev',
    grants: [{ email: GMAIL, role: 'operator' }, { email: EXAMPLETERM8, role: 'member' }],
    published_at: '2026-11-20T10:00:00.000Z',
  };
}

function workDesc() {
  return {
    v: 1,
    instance_id: 'work-mac',
    label: 'Work',
    direct_origin: 'https://work.tailnet.ts.net',
    relay_origin: null,
    grants: [{ email: WORKOP, role: 'operator' }],
    published_at: '2026-11-20T10:00:00.000Z',
  };
}

const OWNERS = new Map([['personal-pc', GMAIL], ['work-mac', GMAIL]]);

function labelsOf(directory) {
  return directory.destinations.map((d) => d.instance_id);
}

describe('constants and paths', () => {
  test('the SPEC literals are the one source', () => {
    assert.equal(GATEWAY_PROTOCOL_VERSION, 1);
    assert.equal(PASS_ALG, 'ES256');
    assert.equal(PASS_TYP, 'pa-pass+jwt');
    assert.equal(PASS_LIFETIME_S, 120);
    assert.equal(PASS_MAX_LIFETIME_S, 180);
    assert.equal(CLOCK_SKEW_S, 30);
    assert.equal(GOOGLE_TOKEN_MAX_AGE_S, 600);
    assert.equal(PASS_FRAGMENT_KEY, 'pass');
    assert.equal(ENROL_SECRET_KEY, 'PA_GATEWAY_ENROL_TOKEN');
    assert.equal(START_PATH, '/start');
    assert.equal(CALLBACK_PATH, '/callback');
    assert.equal(APP_RETURN_PATH, '/app/return');
    assert.equal(APP_REDEEM_PATH, '/api/app/redeem');
    assert.equal(DIRECTORY_PATH, '/api/directory');
    assert.equal(DESCRIPTOR_VERSION, 1);
    assert.equal(DIRECTORY_VERSION, 1);
    assert.deepEqual([...INSTANCE_ID_RE ? [INSTANCE_ID_RE.source] : []], ['^[a-z0-9][a-z0-9-]{2,31}$']);
    assert.equal(descriptorPath('work-mac'), '/api/instances/work-mac/descriptor');
    assert.equal(passFragment('P'), '#pass=P');
    assert.equal(typeof ORIGIN_HELP, 'string');
    assert.ok(ORIGIN_HELP.includes('127.0.0.1'));
  });

  test('START_PARAMS and REDEEM_FIELDS are frozen exact lists', () => {
    assert.deepEqual(START_PARAMS, ['return', 'dest', 'app_challenge', 'hint']);
    assert.deepEqual(REDEEM_FIELDS, ['code', 'verifier']);
    assert.ok(Object.isFrozen(START_PARAMS));
    assert.ok(Object.isFrozen(REDEEM_FIELDS));
  });
});

describe('b64url', () => {
  test('round trip and byte ExampleBank', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255]);
    const text = b64urlEncode(bytes);
    assert.ok(/^[A-Za-z0-9_-]+$/.test(text));
    assert.deepEqual(Array.from(b64urlDecode(text)), Array.from(bytes));
    assert.equal(b64urlEncode(new TextEncoder().encode('hi')), 'aGk'); // no padding
  });

  test('decode refuses padding and foreign characters, never accepts them', () => {
    assert.throws(() => b64urlDecode('aGk='), /b64url: invalid/);
    assert.throws(() => b64urlDecode('a+b/'), /b64url: invalid/);
    assert.throws(() => b64urlDecode('a G k'), /b64url: invalid/);
    assert.throws(() => b64urlDecode(''), /b64url: invalid/);
  });
});

describe('signPass / parsePass / verifyPassSignature', () => {
  test('round trip: header text, payload key order, lifetime, signature', async () => {
    const token = await makePass();
    const parsed = parsePass(token);
    assert.ok(parsed, 'parsePass returns the parsed pass');
    assert.equal(td.decode(b64urlDecode(token.split('.')[0])), '{"alg":"ES256","typ":"pa-pass+jwt","kid":"k1"}');
    assert.deepEqual(Object.keys(parsed.payload), ['iss', 'aud', 'iat', 'exp', 'jti', 'idt']);
    assert.equal(parsed.payload.exp - parsed.payload.iat, 120);
    assert.deepEqual(Array.from(parsed.signingInput), Array.from(te.encode(token.split('.').slice(0, 2).join('.'))));
    assert.equal(await verifyPassSignature(parsed, [K1]), true);
  });

  test('wrong key, unknown kid, alg none, flipped byte, truncated — false or null, never a throw', async () => {
    const token = await makePass();
    const parsed = parsePass(token);
    assert.equal(await verifyPassSignature(parsed, [K_WRONG]), false, 'wrong key');
    assert.equal(await verifyPassSignature(parsed, []), false, 'unknown kid');
    assert.equal(await verifyPassSignature(parsed, [{ ...K1, kid: 'other' }]), false, 'kid mismatch');

    const noneHeader = b64urlEncode(te.encode('{"alg":"none","typ":"pa-pass+jwt","kid":"k1"}'));
    const [, p, s] = token.split('.');
    const noneToken = `${noneHeader}.${p}.${s}`;
    const noneParsed = parsePass(noneToken);
    assert.ok(noneParsed, 'alg:none token still parses (signature step refuses it)');
    assert.equal(await verifyPassSignature(noneParsed, [K1]), false, 'alg none refused');

    const flipped = new Uint8Array(parsed.signature);
    flipped[flipped.length - 1] ^= 0x01;
    assert.equal(await verifyPassSignature({ ...parsed, signature: flipped }, [K1]), false, 'flipped signature byte');

    assert.equal(parsePass(token.split('.').slice(0, 2).join('.')), null, 'truncated to two segments');
    const cutSig = parsePass(token.slice(0, token.length - 5));
    assert.equal(await verifyPassSignature(cutSig, [K1]), false, 'truncated mid-signature refuses');
    assert.equal(parsePass('a.b'), null, 'two segments');
    assert.equal(parsePass('!!!.???.*'), null, 'invalid b64url characters');
    assert.equal(parsePass(42), null, 'non-string');
    assert.equal(parsePass(null), null, 'null');
  });

  test('parsePass demands the right field types', async () => {
    const token = await makePass();
    const [h, p] = token.split('.');
    const badPayload = b64urlEncode(te.encode(JSON.stringify({ iss: 1 })));
    assert.equal(parsePass(`${h}.${badPayload}.${token.split('.')[2]}`), null, 'payload field types');
    const badHeader = b64urlEncode(te.encode(JSON.stringify({ alg: 'ES256' })));
    assert.equal(parsePass(`${badHeader}.${p}.${token.split('.')[2]}`), null, 'header field types');
  });
});

describe('checkPassClaims', () => {
  const opts = { issuer: 'https://gw.example', audience: 'personal-pc', nowSec: NOW, bootSec: NOW - 1000 };

  test('iss', () => {
    assert.deepEqual(checkPassClaims(claimsPayload({ iss: 'https://other.example' }), opts), { error: 'iss' });
  });
  test('aud', () => {
    assert.deepEqual(checkPassClaims(claimsPayload({ aud: 'work-mac' }), opts), { error: 'aud' });
  });
  test('times: non-integer and exp <= iat', () => {
    assert.deepEqual(checkPassClaims(claimsPayload({ iat: NOW + 0.5 }), opts), { error: 'times' });
    assert.deepEqual(checkPassClaims(claimsPayload({ exp: NOW + 120.5 }), opts), { error: 'times' });
    assert.deepEqual(checkPassClaims(claimsPayload({ exp: NOW }), opts), { error: 'times' });
  });
  test('lifetime at 181', () => {
    assert.deepEqual(checkPassClaims(claimsPayload({ exp: NOW + 181 }), opts), { error: 'lifetime' });
    assert.equal(checkPassClaims(claimsPayload({ exp: NOW + 180 }), opts), 'ok', '180 is allowed by this check');
  });
  test('expired at exp+31, ok at exp+30', () => {
    const exp = NOW + 120;
    assert.deepEqual(checkPassClaims(claimsPayload({ exp }), { ...opts, nowSec: exp + 31 }), { error: 'expired' });
    assert.equal(checkPassClaims(claimsPayload({ exp }), { ...opts, nowSec: exp + 30 }), 'ok');
  });
  test('future at now+31', () => {
    const iat = NOW + 31;
    assert.deepEqual(
      checkPassClaims(claimsPayload({ iat, exp: iat + 120 }), { ...opts, nowSec: NOW }),
      { error: 'future' },
    );
  });
  test('boot: iat before bootSec', () => {
    const iat = NOW - 50;
    assert.deepEqual(
      checkPassClaims(claimsPayload({ iat, exp: iat + 120 }), { ...opts, nowSec: NOW, bootSec: NOW }),
      { error: 'boot' },
    );
  });
  test('jti too short', () => {
    assert.deepEqual(checkPassClaims(claimsPayload({ jti: 'short' }), opts), { error: 'jti' });
  });
  test('idt empty', () => {
    assert.deepEqual(checkPassClaims(claimsPayload({ idt: '' }), opts), { error: 'idt' });
  });
  test('ok for a valid payload', () => {
    assert.equal(checkPassClaims(claimsPayload(), opts), 'ok');
  });
});

describe('googleNonceFor', () => {
  test('equals an independent SHA-256 b64url of aud.jti', async () => {
    const expected = createHash('sha256').update('personal-pc.abc').digest('base64url');
    assert.equal(await googleNonceFor('personal-pc', 'abc'), expected);
  });
});

describe('verifyGoogleIdTokenSignature', () => {
  test('true for the RSA-signed token', async () => {
    const tok = await makeIdToken({ iss: 'https://accounts.google.com', aud: 'cid', exp: NOW + 300, nonce: 'n' });
    assert.equal(await verifyGoogleIdTokenSignature(tok, [G1]), true);
  });
  test('false for a payload edited after signing', async () => {
    const tok = await makeIdToken({ iss: 'https://accounts.google.com', aud: 'cid', exp: NOW + 300, nonce: 'n' });
    const [h, , s] = tok.split('.');
    const edited = `${h}.${b64urlEncode(te.encode(JSON.stringify({ iss: 'https://accounts.google.com', aud: 'evil', exp: NOW + 300, nonce: 'n' })))}.${s}`;
    assert.equal(await verifyGoogleIdTokenSignature(edited, [G1]), false);
  });
  test('false for an unknown kid', async () => {
    const tok = await makeIdToken({ iss: 'https://accounts.google.com', aud: 'cid', exp: NOW + 300, nonce: 'n' });
    assert.equal(await verifyGoogleIdTokenSignature(tok, [{ ...G1, kid: 'other' }]), false);
    assert.equal(await verifyGoogleIdTokenSignature(tok, []), false);
  });
  test('false for alg HS256', async () => {
    const tok = await makeIdToken(
      { iss: 'https://accounts.google.com', aud: 'cid', exp: NOW + 300, nonce: 'n' },
      { header: { alg: 'HS256', kid: 'g1', typ: 'JWT' } },
    );
    assert.equal(await verifyGoogleIdTokenSignature(tok, [G1]), false);
  });
  test('malformed tokens are false, never a throw', async () => {
    assert.equal(await verifyGoogleIdTokenSignature('not-a-jwt', [G1]), false);
    assert.equal(await verifyGoogleIdTokenSignature(42, [G1]), false);
  });
});

describe('decodeJwtPayload', () => {
  test('decodes segment 1, null for garbage, never throws', async () => {
    const tok = await makeIdToken({ a: 1 });
    assert.deepEqual(decodeJwtPayload(tok), { a: 1 });
    assert.equal(decodeJwtPayload('x.y'), null);
    assert.equal(decodeJwtPayload('!!!.???'), null);
    assert.equal(decodeJwtPayload(null), null);
  });
});

describe('isLowercaseEmail', () => {
  test('the one email rule', () => {
    assert.equal(isLowercaseEmail('a@b.c'), true);
    assert.equal(isLowercaseEmail('A@b.c'), false);
    assert.equal(isLowercaseEmail('a b@c.d'), false);
    assert.equal(isLowercaseEmail('ab.c'), false);
    assert.equal(isLowercaseEmail(''), false);
    assert.equal(isLowercaseEmail(null), false);
    assert.equal(isLowercaseEmail(42), false);
  });
});

describe('normalizeOrigin', () => {
  test('https and loopback http only, origin-shaped only', () => {
    assert.equal(normalizeOrigin('https://A.Example/'), 'https://a.example');
    assert.equal(normalizeOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
    assert.equal(normalizeOrigin('https://pc.tailnet.ts.net'), 'https://pc.tailnet.ts.net');
    assert.equal(normalizeOrigin('http://example.com'), null);
    assert.equal(normalizeOrigin('https://x/y'), null);
    assert.equal(normalizeOrigin('https://u:p@x'), null);
    assert.equal(normalizeOrigin('https://x?q=1'), null);
    assert.equal(normalizeOrigin('https://x#f'), null);
    assert.equal(normalizeOrigin(42), null);
    assert.equal(normalizeOrigin(null), null);
  });
});

describe('validateDescriptor', () => {
  test('the SPEC example is ok', () => {
    assert.equal(validateDescriptor(personalDesc()), 'ok');
  });

  test('each rule violated once', () => {
    assert.deepEqual(validateDescriptor({
      ...personalDesc(),
      grants: [{ email: 'USER4@EXAMPLE.COM', role: 'operator' }],
    }), { error: 'grants' }, 'uppercase email');

    assert.deepEqual(validateDescriptor({
      ...personalDesc(),
      grants: [{ email: GMAIL, role: 'operator' }, { email: GMAIL, role: 'member' }],
    }), { error: 'grants' }, 'duplicate grant');

    assert.deepEqual(validateDescriptor({
      ...personalDesc(),
      grants: [{ email: GMAIL, role: 'admin' }],
    }), { error: 'grants' }, 'bad role');

    assert.deepEqual(validateDescriptor({
      ...workDesc(),
      relay_origin: workDesc().direct_origin,
    }), { error: 'relay_origin' }, 'relay_origin === direct_origin');

    assert.deepEqual(validateDescriptor({
      ...personalDesc(),
      direct_origin: 'https://x/y',
    }), { error: 'direct_origin' }, 'origin with a path');

    assert.deepEqual(validateDescriptor({ ...personalDesc(), owner: GMAIL }), { error: 'unknown-key:owner' }, 'unknown key (DP-5c: owner is index-only)');

    assert.deepEqual(validateDescriptor({ ...personalDesc(), v: 2 }), { error: 'v' });

    const many = Array.from({ length: 51 }, (_, i) => ({ email: `u${i}@x.com`, role: 'member' }));
    assert.deepEqual(validateDescriptor({ ...personalDesc(), grants: many }), { error: 'grants' }, '51 grants');
  });

  test('grants entries must be exactly {email, role}', () => {
    assert.deepEqual(validateDescriptor({
      ...personalDesc(),
      grants: [{ email: GMAIL, role: 'operator', extra: 1 }],
    }), { error: 'grants' });
    assert.deepEqual(validateDescriptor({ ...personalDesc(), grants: [] }), { error: 'grants' });
    assert.deepEqual(validateDescriptor({ ...personalDesc(), grants: 'nope' }), { error: 'grants' });
    assert.deepEqual(validateDescriptor({ ...personalDesc(), published_at: 'not-a-date' }), { error: 'published_at' });
    assert.deepEqual(validateDescriptor(null), { error: 'v' }, 'non-object never throws');
  });
});

describe('directoryFor', () => {
  const descs = [personalDesc(), workDesc()];

  test('[gmail] sees Personal then Work (owner link via owners)', () => {
    const dir = directoryFor(descs, [GMAIL], OWNERS);
    assert.equal(dir.v, 1);
    assert.deepEqual(dir.identities, [GMAIL]);
    assert.deepEqual(labelsOf(dir), ['personal-pc', 'work-mac']);
    assert.deepEqual(
      dir.destinations.map((d) => [d.instance_id, d.role, d.sign_in_email]),
      [
        ['personal-pc', 'operator', GMAIL],
        // Work via the OWNER link: sign_in_email is the descriptor's first
        // operator grant (workop), never the owner identity itself
        // (contract 4's example output).
        ['work-mac', 'operator', WORKOP],
      ],
    );
    assert.equal('kind' in dir.destinations[0], false, 'kind is NOT emitted');
  });

  test('[workop] sees Work only', () => {
    assert.deepEqual(labelsOf(directoryFor(descs, [WORKOP], OWNERS)), ['work-mac']);
  });

  test('[exampleterm8] sees Personal only, role member', () => {
    const dir = directoryFor(descs, [EXAMPLETERM8], OWNERS);
    assert.deepEqual(labelsOf(dir), ['personal-pc']);
    assert.equal(dir.destinations[0].role, 'member');
    assert.equal(dir.destinations[0].sign_in_email, EXAMPLETERM8);
  });

  test('[stranger] sees nothing', () => {
    assert.deepEqual(labelsOf(directoryFor(descs, ['user7@example.com'], OWNERS)), []);
  });

  test('[workop, gmail]: both entries are grant entries, order by label', () => {
    const dir = directoryFor(descs, [WORKOP, GMAIL], OWNERS);
    assert.deepEqual(labelsOf(dir), ['personal-pc', 'work-mac']);
    assert.deepEqual(
      dir.destinations.map((d) => [d.instance_id, d.sign_in_email]),
      [['personal-pc', GMAIL], ['work-mac', WORKOP]],
    );
  });

  test('an invalid descriptor in the list is skipped, never throws', () => {
    const dir = directoryFor([null, 'junk', { v: 1 }, { ...personalDesc(), v: 2 }, workDesc()], [WORKOP], OWNERS);
    assert.deepEqual(labelsOf(dir), ['work-mac']);
    assert.deepEqual(directoryFor([], [GMAIL], OWNERS).destinations, []);
    assert.deepEqual(directoryFor('nope', [GMAIL], OWNERS).destinations, []);
  });

  test('relay_origin null is emitted as null', () => {
    const dir = directoryFor(descs, [WORKOP], OWNERS);
    assert.equal(dir.destinations[0].relay_origin, null);
  });

  // DP-5(c): the owner link comes ONLY from the owners Map (the enrol index).
  describe('owner link is index-only (DP-5c)', () => {
    test('empty owners Map: [gmail] sees Personal only', () => {
      assert.deepEqual(labelsOf(directoryFor(descs, [GMAIL], new Map())), ['personal-pc']);
    });

    test('work-mac owned by exampleterm8: [exampleterm8] sees Personal (member) then Work (owner, sign_in workop)', () => {
      const dir = directoryFor(descs, [EXAMPLETERM8], new Map([['work-mac', EXAMPLETERM8]]));
      assert.deepEqual(labelsOf(dir), ['personal-pc', 'work-mac']);
      assert.deepEqual(
        dir.destinations.map((d) => [d.instance_id, d.role, d.sign_in_email]),
        [['personal-pc', 'member', EXAMPLETERM8], ['work-mac', 'operator', WORKOP]],
      );
      test('grant entries sort before owner entries', () => {
        const d2 = directoryFor(descs, [EXAMPLETERM8, GMAIL], new Map([['work-mac', EXAMPLETERM8]]));
        assert.deepEqual(labelsOf(d2), ['personal-pc', 'work-mac']);
        assert.deepEqual(
          d2.destinations.map((d) => [d.role, d.sign_in_email]),
          [['member', EXAMPLETERM8], ['operator', WORKOP]],
        );
        assert.equal(d2.destinations[0].sign_in_email, EXAMPLETERM8, 'Personal via the FIRST granted identity (exampleterm8)');
        assert.equal(d2.destinations[1].sign_in_email, WORKOP, 'Work via the exampleterm8 owner link');
      });
    });

    test('[gmail] with exampleterm8 owning work-mac sees Personal only', () => {
      assert.deepEqual(labelsOf(directoryFor(descs, [GMAIL], new Map([['work-mac', EXAMPLETERM8]]))), ['personal-pc']);
    });

    test('a Work descriptor carrying owner: gmail is INVALID with an empty owners Map — no Work entry for anyone', () => {
      const poison = { ...workDesc(), owner: GMAIL };
      assert.deepEqual(directoryFor([personalDesc(), poison], [GMAIL], new Map()), { v: 1, identities: [GMAIL], destinations: [directoryFor([personalDesc()], [GMAIL], new Map()).destinations[0]] });
      assert.deepEqual(labelsOf(directoryFor([poison], [GMAIL], OWNERS)), [], 'invalid even with an owners Map — the descriptor itself fails');
    });

    test('owners given as a plain object, null, or with invalid values — no owner entry, no throw', () => {
      assert.deepEqual(labelsOf(directoryFor(descs, [GMAIL], { 'work-mac': GMAIL })), ['personal-pc']);
      assert.deepEqual(labelsOf(directoryFor(descs, [GMAIL], null)), ['personal-pc']);
      assert.deepEqual(labelsOf(directoryFor(descs, [GMAIL], undefined)), ['personal-pc']);
      assert.deepEqual(labelsOf(directoryFor(descs, [GMAIL], new Map([['work-mac', 'USER8@EXAMPLE.COM']]))), ['personal-pc'], 'uppercase value counts as absent');
      assert.deepEqual(labelsOf(directoryFor(descs, [GMAIL], new Map([['work-mac', 'nope']]))), ['personal-pc'], 'non-email value counts as absent');
    });

    test('instance id constructor with an empty owners Map — no owner entry', () => {
      const tricky = { ...workDesc(), instance_id: 'constructor' };
      assert.deepEqual(
        labelsOf(directoryFor([tricky], [GMAIL], new Map())),
        [],
        'prototype-path instance id never yields an owner entry',
      );
      const granted = directoryFor([tricky], [WORKOP], new Map());
      assert.deepEqual(
        granted.destinations.map((d) => [d.instance_id, d.role, d.sign_in_email]),
        [['constructor', 'operator', WORKOP]],
        'the GRANT path still applies exactly once — no duplicate owner entry',
      );
    });
  });
});

describe('purity pin', () => {
  test('module source: no Buffer, no node: imports, no require', () => {
    const src = readFileSync(new URL('../gateway-protocol.js', import.meta.url), 'utf8');
    assert.equal(/Buffer/.test(src), false, 'no Buffer');
    assert.equal(/from 'node:/.test(src), false, "no from 'node:");
    assert.equal(/require\(/.test(src), false, 'no require(');
  });

  test('newJti is b64url of 16 random bytes (22 chars, distinct)', () => {
    const a = newJti();
    const b = newJti();
    assert.equal(a.length, 22);
    assert.notEqual(a, b);
  });

  test('sha256B64url matches the nonce derivation', async () => {
    assert.equal(await sha256B64url('personal-pc.abc'), await googleNonceFor('personal-pc', 'abc'));
  });
});
