/**
 * Gateway config tests (cloud-gateway WP-05, SPEC contract 2): the
 * `voice_inbox.gateway` block of config.yaml through the REAL `loadConfig`.
 * Written red-first (the `gateway` field does not exist at the WP-05 base —
 * every read goes through `(cfg as any).gateway` so the file compiles before
 * the type lands); the absent-block case is the only one that trivially
 * passes at the base.
 *
 * DP-5(c): there is NO `owner` key — a leftover `owner:` line inside the
 * block is inert (ignored like any unknown key), exactly like the `sso`
 * block precedent.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, loadConfig } from '../config.js';

const X43 = 'A'.repeat(43); // a shape-valid P-256 coordinate (43 b64url chars)

/** Load a config.yaml whose voice_inbox block is `extraYaml` (indented by
 * two) and return the gateway field (compiles pre-implementation). */
function loadGateway(extraYaml: string): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-gw-cfg-'));
  try {
    const path = join(dir, 'config.yaml');
    writeFileSync(
      path,
      `voice_inbox:\n  inbox_topic: "0_0"\n${extraYaml}`,
      'utf8'
    );
    const cfg = loadConfig(path, {});
    return (cfg as unknown as Record<string, unknown>)['gateway'];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The SPEC contract-2 example (origins deliberately sloppy: uppercase
 * scheme + trailing slash must normalize away). */
const SPEC_EXAMPLE = `  gateway:
    url: HTTPS://X.ts.net/
    instance_id: personal-pc
    label: Personal
    direct_origin: https://node.tailnet.ts.net
    pass_keys:
      - { kid: k-20261120-ab12, kty: EC, crv: P-256, x: ${X43}, y: ${X43} }
    publish: true
`;

interface GwOpts {
  url?: string;
  instanceId?: string;
  label?: string;
  directOrigin?: string;
  relayOrigin?: string | null;
  passKeys?: string;
  publish?: string;
  extra?: string;
}

function gatewayBlock(opts: GwOpts): string {
  const lines: string[] = ['  gateway:'];
  lines.push(`    url: ${opts.url ?? 'https://gw.example'}`);
  lines.push(`    instance_id: ${opts.instanceId ?? 'test-pc'}`);
  lines.push(`    label: ${opts.label !== undefined ? JSON.stringify(opts.label) : "'Test pc'"}`);
  lines.push(`    direct_origin: ${opts.directOrigin ?? 'http://127.0.0.1:8787'}`);
  if (opts.relayOrigin !== null) lines.push(`    relay_origin: ${opts.relayOrigin ?? 'https://relay.example'}`);
  lines.push(`    pass_keys:${opts.passKeys ?? `\n      - { kid: k1, kty: EC, crv: P-256, x: ${X43}, y: ${X43} }`}`);
  if (opts.publish !== undefined) lines.push(`    publish: ${opts.publish}`);
  if (opts.extra) lines.push(opts.extra);
  return lines.join('\n') + '\n';
}

function assertConfigError(extraYaml: string, keyName: string): void {
  assert.throws(
    () => loadGateway(extraYaml),
    (e: unknown) => {
      assert.ok(e instanceof ConfigError, `expected ConfigError, got ${String(e)}`);
      assert.ok(
        e.message.includes(keyName),
        `ConfigError message should name ${keyName}, got: ${e.message}`
      );
      return true;
    }
  );
}

describe('voice_inbox.gateway config parsing (SPEC contract 2)', () => {
  it('GW-CFG-1: the SPEC example parses to exactly the seven keys with normalized origins', () => {
    const gw = loadGateway(SPEC_EXAMPLE) as Record<string, unknown> | undefined;
    assert.ok(gw, 'gateway is undefined — red at the WP-05 base');
    assert.deepEqual(
      Object.keys(gw).sort(),
      ['directOrigin', 'instanceId', 'label', 'passKeys', 'publish', 'relayOrigin', 'url'],
      `gateway keys must be exactly the contract-2 set, got ${Object.keys(gw).join(',')}`
    );
    assert.equal(gw['url'], 'https://x.ts.net'); // HTTPS://X.ts.net/ normalized
    assert.equal(gw['instanceId'], 'personal-pc');
    assert.equal(gw['label'], 'Personal');
    assert.equal(gw['directOrigin'], 'https://node.tailnet.ts.net');
    assert.equal(gw['relayOrigin'], undefined); // optional, absent ⇒ undefined
    assert.deepEqual(gw['passKeys'], [
      { kid: 'k-20261120-ab12', kty: 'EC', crv: 'P-256', x: X43, y: X43 },
    ]);
    assert.equal(gw['publish'], true); // default true
    assert.equal('owner' in gw, false, 'a descriptor/config owner key must never parse (DP-5c)');
  });

  it('GW-CFG-2: absent gateway block ⇒ gateway stays undefined (zero upgrade change)', () => {
    assert.equal(loadGateway(''), undefined);
  });

  it('GW-CFG-3: relay_origin normalizes too', () => {
    const gw = loadGateway(gatewayBlock({ relayOrigin: 'HTTPS://Relay.Example/' })) as Record<string, unknown>;
    assert.equal(gw['relayOrigin'], 'https://relay.example');
  });

  it('GW-CFG-4: publish: false parses as false', () => {
    const gw = loadGateway(gatewayBlock({ publish: 'false' })) as Record<string, unknown>;
    assert.equal(gw['publish'], false);
  });

  it('GW-CFG-5: url with a path throws naming voice_inbox.gateway.url', () => {
    assertConfigError(gatewayBlock({ url: 'https://x.ts.net/foo' }), 'voice_inbox.gateway.url');
  });

  it('GW-CFG-6: a too-short instance_id throws naming voice_inbox.gateway.instance_id', () => {
    assertConfigError(gatewayBlock({ instanceId: 'A' }), 'voice_inbox.gateway.instance_id');
  });

  it('GW-CFG-7: an empty label throws naming voice_inbox.gateway.label', () => {
    assertConfigError(gatewayBlock({ label: '' }), 'voice_inbox.gateway.label');
  });

  it('GW-CFG-8: direct_origin equal to url throws naming voice_inbox.gateway.direct_origin', () => {
    assertConfigError(gatewayBlock({ directOrigin: 'https://gw.example' }), 'voice_inbox.gateway.direct_origin');
  });

  it('GW-CFG-9: empty pass_keys throws naming voice_inbox.gateway.pass_keys', () => {
    assertConfigError(gatewayBlock({ passKeys: ' []' }), 'voice_inbox.gateway.pass_keys');
  });

  it('GW-CFG-10: a P-384 key throws naming voice_inbox.gateway.pass_keys', () => {
    assertConfigError(
      gatewayBlock({
        passKeys: `\n      - { kid: k1, kty: EC, crv: P-384, x: ${X43}, y: ${X43} }`,
      }),
      'voice_inbox.gateway.pass_keys'
    );
  });

  it('GW-CFG-11: duplicate kids throw naming voice_inbox.gateway.pass_keys', () => {
    const dup = `      - { kid: dup, kty: EC, crv: P-256, x: ${X43}, y: ${X43} }`;
    assertConfigError(gatewayBlock({ passKeys: `\n${dup}\n${dup}` }), 'voice_inbox.gateway.pass_keys');
  });

  it('GW-CFG-11b: a pass key entry with an extra field throws (exactly the five fields, RECHECK-1)', () => {
    // Contract 2: "array of 1..4 mappings with exactly those five string
    // fields" — the same exact-keys strictness validateDescriptor applies to
    // descriptor grants. An entry carrying more is a typo, not a feature.
    assertConfigError(
      gatewayBlock({
        passKeys: `\n      - { kid: k1, kty: EC, crv: P-256, x: ${X43}, y: ${X43}, note: extra }`,
      }),
      'voice_inbox.gateway.pass_keys'
    );
  });

  it('GW-CFG-12: five pass keys throw (1..4 allowed)', () => {
    const one = `      - { kid: k, kty: EC, crv: P-256, x: ${X43}, y: ${X43} }`;
    const five = [1, 2, 3, 4, 5].map((i) => one.replace('kid: k,', `kid: k${i},`)).join('\n');
    assertConfigError(gatewayBlock({ passKeys: `\n${five}` }), 'voice_inbox.gateway.pass_keys');
  });

  it('GW-CFG-13: a leftover owner line is INERT (DP-5c) — no throw, never parsed', () => {
    for (const owner of ['  exampleterm11@example.com', '"nope"']) {
      const block = gatewayBlock({}) + `    owner: ${owner}\n`;
      const gw = loadGateway(block) as Record<string, unknown> | undefined;
      assert.ok(gw, `owner line ${owner} must not break the parse`);
      assert.equal('owner' in gw, false, `owner must never appear on the parsed object (${owner})`);
    }
  });
});
