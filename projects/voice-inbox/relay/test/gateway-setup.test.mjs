/**
 * gateway-setup.test.mjs — tests for scripts/gateway_setup.mjs
 * (cloud-gateway wave WP-07; SPEC contracts 3, 5, 15 + the DP-5 amendment).
 *
 * NO network, NO real wrangler child, NO contact with any Cloudflare account:
 * every subcommand case runs through the exported `runSubcommand(argv, deps)`
 * seam with a recording `runWrangler` stub (same `(args, opts)` signature and
 * `{code, stdout, stderr}` result shape as `spawnCapture` in relay_setup.mjs).
 * Pure helper cases run over the REAL tracked example file
 * (relay/wrangler.gateway.toml.example) so the tests consume real producer
 * output, never a hand-built stand-in for the template.
 *
 * Machine rule: plain .mjs registered as a real node:test suite; scoped run
 * `PA_BUILD_LOCK=0 PA_ALLOW_STALE_DIST=1 npm test -- gateway-setup.test.mjs`
 * (the sanctioned relay-suite escape hatch — .mjs suites never import dist/).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Temp PA_HOME is armed BEFORE the first import: test 6 proves the import
// itself ran nothing (no spawn, no file write) with a fresh home to watch.
const importHome = mkdtempSync(join(tmpdir(), 'gw-setup-import-'));
process.env.PA_HOME = importHome;

const gw = await import('../../scripts/gateway_setup.mjs');
const {
  appendToSecretsEnv,
  maskSecret,
  parseSecretsValue,
  resolveWranglerAuth,
} = await import('../../scripts/relay_setup.mjs');
const { enrolledOriginsOf, enrolledOwnerOf } = await import('../gateway.js');
const { ENROL_SECRET_KEY } = await import('../gateway-protocol.js');

// Observed right after the first import, before the runner arms anything of
// its own — asserted inside test 6 below.
const resourcesAfterImport = process.getActiveResourcesInfo();

const EXAMPLE_TEXT = readFileSync(
  new URL('../wrangler.gateway.toml.example', import.meta.url),
  'utf8'
);

const FAKE_TOKEN = 'cf-fake-token-wp07';
const FAKE_ACCOUNT = 'cf-fake-account-wp07';
const FAKE_NS = 'kvdir1234567890';

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

/** Runs `fn` with CF_RELAY_* scrubbed from process.env (restores after). */
async function withoutCfProcessEnv(fn) {
  const savedT = process.env.CF_RELAY_API_TOKEN;
  const savedA = process.env.CF_RELAY_ACCOUNT_ID;
  delete process.env.CF_RELAY_API_TOKEN;
  delete process.env.CF_RELAY_ACCOUNT_ID;
  try {
    return await fn();
  } finally {
    if (savedT !== undefined) process.env.CF_RELAY_API_TOKEN = savedT;
    if (savedA !== undefined) process.env.CF_RELAY_ACCOUNT_ID = savedA;
  }
}

/** One fresh temp world: PA_HOME + a relay dir with the real example copied in. */
function makeWorld({ withSecrets = {}, withLiveConfig = null } = {}) {
  const paHome = mkdtempSync(join(tmpdir(), 'gw-setup-home-'));
  mkdirSync(join(paHome, 'voice-inbox', 'gateway'), { recursive: true });
  const relayDir = mkdtempSync(join(tmpdir(), 'gw-setup-relay-'));
  writeFileSync(join(relayDir, 'wrangler.gateway.toml.example'), EXAMPLE_TEXT);
  if (withLiveConfig !== null) {
    writeFileSync(join(relayDir, 'wrangler.gateway.toml'), withLiveConfig);
  }
  if (Object.keys(withSecrets).length > 0) {
    let text = '';
    for (const [k, v] of Object.entries(withSecrets)) text = appendToSecretsEnv(text, k, v);
    writeFileSync(join(paHome, 'secrets.env'), text);
  }
  return { paHome, relayDir, secretsPath: join(paHome, 'secrets.env') };
}

/**
 * Recording runWrangler stub. handlers: map from an argv PREFIX
 * (e.g. 'whoami', 'kv key get instances', 'deploy') to fn(args, opts);
 * the longest matching prefix wins, unmatched calls answer {code:0}.
 */
function makeStub({ handlers = {}, failSecret = null } = {}) {
  const calls = [];
  const stub = async (args, opts = {}) => {
    calls.push({ args: [...args], opts: { ...opts } });
    if (failSecret && args[0] === 'secret' && args[1] === 'put' && args[2] === failSecret) {
      return { code: 1, stdout: '', stderr: `boom: ${failSecret} refused` };
    }
    let handler = null;
    for (let i = args.length; i >= 1 && handler === null; i--) {
      handler = handlers[args.slice(0, i).join(' ')] ?? null;
    }
    if (handler) return handler(args, opts);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { stub, calls };
}

const LIVE_CONFIG_TWO_ENTRY = [
  '# gateway live config fixture',
  'name = "pa-gateway"',
  '',
  '[[kv_namespaces]]',
  'binding = "DIRECTORY"',
  `id = "${FAKE_NS}"`,
  '',
  '[vars]',
  'GOOGLE_CLIENT_ID = "cid"',
  'PASS_KID = "k-20261120-ab12"',
  'APP_PACKAGE = ""',
  'APP_CERT_SHA256 = ""',
  '',
].join('\n');

function twoEntryIndexJson() {
  return JSON.stringify({
    v: 1,
    instances: [
      {
        instance_id: 'alpha-01',
        enrol_sha256: 'a'.repeat(64),
        enrolled_at: '2026-11-19T10:00:00.000Z',
        origins: ['https://alpha.example'],
        owner: 'exampleterm11@example.com',
      },
      {
        instance_id: 'work-mac',
        enrol_sha256: 'b'.repeat(64),
        enrolled_at: '2026-11-19T11:00:00.000Z',
        origins: ['https://work.example'],
        owner: 'user9@example.com',
      },
    ],
  });
}

// --- 1. buildGatewayLiveConfig (real tracked example = real producer output) --

test('buildGatewayLiveConfig changes only the six values on the real example', () => {
  const out = gw.buildGatewayLiveConfig(EXAMPLE_TEXT, {
    name: 'gw-wave-worker', // the example's own name is already pa-gateway — use a different one so all six lines move
    kvId: 'kv-live-id',
    clientId: 'cid.apps.googleusercontent.com',
    passKid: 'k-20261120-ab12',
    appPackage: 'com.exampleterm11.voiceinbox',
    appCertSha256: 'aa:11,bb:22',
  });
  const inLines = EXAMPLE_TEXT.split('\n');
  const outLines = out.split('\n');
  assert.equal(outLines.length, inLines.length, 'line count must not change');
  const six = /^name[ \t]*=|^id[ \t]*=|^GOOGLE_CLIENT_ID[ \t]*=|^PASS_KID[ \t]*=|^APP_PACKAGE[ \t]*=|^APP_CERT_SHA256[ \t]*=/;
  let changed = 0;
  for (let i = 0; i < inLines.length; i++) {
    if (inLines[i] === outLines[i]) continue;
    changed += 1;
    assert.match(inLines[i], six, `unexpected line changed: ${JSON.stringify(inLines[i])}`);
  }
  assert.equal(changed, 6);
  assert.ok(out.includes('name = "gw-wave-worker"'));
  assert.ok(out.includes('id = "kv-live-id"'));
  assert.ok(out.includes('GOOGLE_CLIENT_ID = "cid.apps.googleusercontent.com"'));
  assert.ok(out.includes('PASS_KID = "k-20261120-ab12"'));
  assert.ok(out.includes('APP_PACKAGE = "com.exampleterm11.voiceinbox"'));
  assert.ok(out.includes('APP_CERT_SHA256 = "aa:11,bb:22"'));
});

test('buildGatewayLiveConfig keeps CRLF on a CRLF copy', () => {
  const crlf = EXAMPLE_TEXT.replace(/\r?\n/g, '\r\n');
  const out = gw.buildGatewayLiveConfig(crlf, {
    name: 'n', kvId: 'kv', clientId: 'c', passKid: 'k', appPackage: 'p', appCertSha256: '',
  });
  assert.ok(!/\r[^\n]/.test(out.replace(/\r\n/g, '')), 'every CR must sit before an LF');
  assert.ok(out.includes('\r\n'));
  for (const line of out.split('\r\n')) {
    assert.ok(!line.includes('\r'), `stray CR inside a line: ${JSON.stringify(line)}`);
  }
});

// --- 2. parseKvNamespaceList / pickKvNamespace -------------------------------

test('parseKvNamespaceList + pickKvNamespace pick the directory namespace', () => {
  const exact = gw.parseKvNamespaceList(JSON.stringify([{ id: 'aaa', title: 'pa-gateway-directory' }]));
  assert.deepEqual(exact, [{ id: 'aaa', title: 'pa-gateway-directory' }]);
  assert.equal(gw.pickKvNamespace(exact, 'pa-gateway'), 'aaa');

  const generic = gw.parseKvNamespaceList('noise before\n[{"id":"bbb","title":"directory"}]\nnoise after');
  assert.deepEqual(generic, [{ id: 'bbb', title: 'directory' }]);
  assert.equal(gw.pickKvNamespace(generic, 'pa-gateway'), 'bbb');

  const empty = gw.parseKvNamespaceList('[]');
  assert.deepEqual(empty, []);
  assert.equal(gw.pickKvNamespace(empty, 'pa-gateway'), null);
});

// --- 3. the enrol index helpers (SPEC contract 3, DP-5(c) owner) --------------

test('upsertEnrolIndex builds and maintains the canonical index', () => {
  // from null
  const first = gw.upsertEnrolIndex(
    null, 'work-mac', 'b'.repeat(64), '2026-11-20T10:00:00.000Z',
    ['https://work.example', 'https://work2.example'], 'user9@example.com'
  );
  const parsedFirst = JSON.parse(first);
  assert.equal(parsedFirst.v, 1);
  assert.equal(parsedFirst.instances.length, 1);
  assert.deepEqual(
    Object.keys(parsedFirst.instances[0]),
    ['instance_id', 'enrol_sha256', 'enrolled_at', 'origins', 'owner'],
    'entry key order is pinned'
  );
  assert.equal(parsedFirst.instances[0].owner, 'user9@example.com');

  // replaces same id, keeps others, sorted by instance_id
  const prev = twoEntryIndexJson();
  const out = gw.upsertEnrolIndex(
    prev, 'work-mac', 'c'.repeat(64), '2026-11-20T11:00:00.000Z',
    ['https://new.example'], 'user9@example.com'
  );
  const parsed = JSON.parse(out);
  assert.equal(parsed.instances.length, 2);
  assert.deepEqual(
    parsed.instances.map((e) => e.instance_id),
    ['alpha-01', 'work-mac'],
    'entries sorted by instance_id'
  );
  const work = parsed.instances.find((e) => e.instance_id === 'work-mac');
  assert.equal(work.enrol_sha256, 'c'.repeat(64));
  assert.deepEqual(work.origins, ['https://new.example']);
  const alpha = parsed.instances.find((e) => e.instance_id === 'alpha-01');
  assert.deepEqual(alpha, JSON.parse(prev).instances[0], 'other entry untouched');

  // origin count bounds
  assert.throws(() => gw.upsertEnrolIndex(null, 'i', 'h', 't', [], 'a@b.c'), /origin/);
  assert.throws(() => gw.upsertEnrolIndex(null, 'i', 'h', 't', ['https://a.example', 'https://b.example', 'https://c.example', 'https://d.example', 'https://e.example'], 'a@b.c'), /origin/);

  // owner discipline (DP-5(c): only a lowercase email)
  assert.throws(() => gw.upsertEnrolIndex(null, 'i', 'h', 't', ['https://a.example'], 'USER8@EXAMPLE.COM'), /owner/);
  assert.throws(() => gw.upsertEnrolIndex(null, 'i', 'h', 't', ['https://a.example'], 'nope'), /owner/);
  assert.throws(() => gw.upsertEnrolIndex(null, 'i', 'h', 't', ['https://a.example'], undefined), /owner/);
});

test('setEnrolOrigins replaces only origins; removeFromEnrolIndex drops one entry', () => {
  const prev = twoEntryIndexJson();

  const updated = gw.setEnrolOrigins(prev, 'work-mac', ['https://n1.example', 'https://n2.example']);
  const parsed = JSON.parse(updated);
  const work = parsed.instances.find((e) => e.instance_id === 'work-mac');
  assert.deepEqual(work.origins, ['https://n1.example', 'https://n2.example']);
  assert.equal(work.enrol_sha256, 'b'.repeat(64), 'token hash untouched');
  assert.equal(work.enrolled_at, '2026-11-19T11:00:00.000Z', 'enrolled_at untouched');
  assert.equal(work.owner, 'user9@example.com', 'owner untouched');
  assert.throws(() => gw.setEnrolOrigins(prev, 'nope-mac', ['https://x.example']), /not enrolled/);

  const removed = gw.removeFromEnrolIndex(prev, 'work-mac');
  const parsedRemoved = JSON.parse(removed);
  assert.deepEqual(
    parsedRemoved.instances,
    [JSON.parse(prev).instances[0]],
    'other entries deep-equal before/after'
  );
  assert.throws(() => gw.removeFromEnrolIndex(prev, 'nope-mac'), (err) => err instanceof Error && err.message === 'not enrolled: nope-mac');
  assert.throws(() => gw.removeFromEnrolIndex(null, 'work-mac'), /not enrolled: work-mac/);
  assert.throws(() => gw.removeFromEnrolIndex('{oops', 'work-mac'), /not enrolled: work-mac/);
  assert.equal(
    gw.removeFromEnrolIndex(JSON.stringify({ v: 1, instances: [JSON.parse(prev).instances[0]] }), 'alpha-01'),
    '{"v":1,"instances":[]}',
    'the last entry leaving leaves the empty index'
  );
});

test('upsert result reads back through the WP-06 consumers (shared-shape pin)', () => {
  const out = gw.upsertEnrolIndex(
    null, 'work-mac', sha256Hex('wp07-fixture-token'), '2026-11-20T10:00:00.000Z',
    ['https://work.example', 'https://work2.example'], 'user9@example.com'
  );
  assert.deepEqual(
    enrolledOriginsOf(out, 'work-mac'),
    ['https://work.example', 'https://work2.example']
  );
  assert.equal(enrolledOwnerOf(out, 'work-mac'), 'user9@example.com');
  // the hash discipline: the hash rides the index, the raw token never does
  assert.ok(out.includes(sha256Hex('wp07-fixture-token')));
  assert.ok(!out.includes('wp07-fixture-token'));
});

test('a full enrol stores the hash, never the raw token (enrol path)', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeWorld({
      withSecrets: { CF_RELAY_API_TOKEN: FAKE_TOKEN, CF_RELAY_ACCOUNT_ID: FAKE_ACCOUNT },
      withLiveConfig: LIVE_CONFIG_TWO_ENTRY,
    });
    const stub = makeStub({
      handlers: { 'kv key get instances': () => ({ code: 1, stdout: '', stderr: 'key not found' }) },
    });
    const logs = [];
    const code = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--owner', 'exampleterm11@Example.com', '--origin', 'https://a.example', '--out', join(world.paHome, 'token.txt')],
      { runWrangler: stub.stub, paHome: () => world.paHome, relayDir: world.relayDir, log: (l) => logs.push(String(l)), fetchFn: async () => { throw new Error('unused'); } }
    );
    assert.equal(code, 0);
    const put = stub.calls.find((c) => c.args[0] === 'kv' && c.args[1] === 'key' && c.args[2] === 'put');
    assert.ok(put, 'the index put must have happened');
    const tokenFromFile = parseSecretsValue(readFileSync(join(world.paHome, 'token.txt'), 'utf8'), ENROL_SECRET_KEY);
    assert.ok(tokenFromFile);
    assert.ok(!put.args[4].includes(tokenFromFile), 'raw token must never ride the index');
    assert.ok(put.args[4].includes(sha256Hex(tokenFromFile)), 'the token hash must ride the index');
    rmSync(world.paHome, { recursive: true, force: true });
    rmSync(world.relayDir, { recursive: true, force: true });
  });
});

// --- 4. newKid ----------------------------------------------------------------

test('newKid formats k-YYYYMMDD-xxxx', () => {
  assert.equal(gw.newKid(new Date('2026-11-20T00:00:00Z'), 'ab12'), 'k-20261120-ab12');
});

// --- 5. readAssetlinksFingerprints ---------------------------------------------

test('readAssetlinksFingerprints joins the cert fingerprints', () => {
  const fixture = JSON.stringify([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: 'com.example.app', sha256_cert_fingerprints: ['AA:11:22', 'BB:33:44'] },
    },
  ]);
  assert.equal(gw.readAssetlinksFingerprints(fixture), 'AA:11:22,BB:33:44');
  assert.equal(gw.readAssetlinksFingerprints('[]'), '');
  assert.equal(gw.readAssetlinksFingerprints('not json'), '');
});

// --- 6. main-entry guard -------------------------------------------------------

test('importing gateway_setup.mjs runs nothing (no spawn, no file write)', () => {
  assert.ok(!resourcesAfterImport.includes('ChildProcess'), 'import must not leave a child process');
  assert.ok(!resourcesAfterImport.includes('TCPSocketWrap'), 'import must not open a socket');
  // The import home was armed BEFORE the first import (line 28): a module that
  // wrote anything at import time (state, keys, secrets) would have left an
  // entry here. Empty is the only passing state — RECHECK-1 replaced the old
  // vacuous path-segment-count assertion with this real one.
  const leftovers = existsSync(importHome) ? readdirSync(importHome) : ['<home missing>'];
  assert.deepEqual(leftovers, [], 'the import must not write anything under PA_HOME');
  rmSync(importHome, { recursive: true, force: true });
});

// --- 7. structural: no own process spawning; every wrangler child configured ---

test('the source spawns nothing itself and configures every wrangler child', () => {
  const src = readFileSync(
    new URL('../../scripts/gateway_setup.mjs', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(src, /\bspawn(Sync)?\(|\bexec(File|Sync|FileSync)?\(|child_process/);
  const callSites = [...src.matchAll(/runWrangler\(/g)].map((m) => m.index);
  assert.ok(callSites.length >= 5, 'expected several runWrangler call sites');
  for (const i of callSites) {
    const slice = src.slice(i, i + 400);
    assert.ok(
      slice.includes('useLiveConfig: false'),
      `runWrangler call at offset ${i} must pass useLiveConfig: false`
    );
    assert.ok(
      slice.includes(`'--config'`),
      `runWrangler call at offset ${i} must pass an explicit --config argument`
    );
  }
});

// --- 8. assertGatewayName -------------------------------------------------------

test('assertGatewayName refuses relay Worker names and accepts pa-gateway', () => {
  const relayDir = mkdtempSync(join(tmpdir(), 'gw-setup-names-'));
  writeFileSync(join(relayDir, 'wrangler.toml'), 'name = "relay-personal"\n');
  writeFileSync(join(relayDir, 'wrangler.pa-work-relay.toml'), 'name = "pa-work-relay"\n');
  writeFileSync(join(relayDir, 'wrangler.gateway.toml'), 'name = "pa-gateway"\n');
  const refuse = (name) =>
    assert.throws(
      () => gw.assertGatewayName(name, relayDir),
      (err) => err instanceof Error && err.message === `refusing to deploy the gateway as "${name}": that is a relay Worker`
    );
  refuse('voice-inbox-relay');
  refuse('relay-personal');
  refuse('pa-work-relay');
  assert.doesNotThrow(() => gw.assertGatewayName('pa-gateway', relayDir));
  assert.doesNotThrow(() => gw.assertGatewayName('some-other-gateway', relayDir));
  rmSync(relayDir, { recursive: true, force: true });
});

// --- 8b. deploy/keys CLI hygiene (RECHECK-1, WP-07 finding 3b/3c) ---------------

test('deploy value flags refuse a missing or --prefixed value; keys refuses stray args', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeWorld({});
    const stub = makeStub({});
    const deps = {
      runWrangler: stub.stub,
      paHome: () => world.paHome,
      relayDir: world.relayDir,
      log: () => {},
      fetchFn: async () => {
        throw new Error('unused');
      },
    };
    // A dangling --name (no value) must refuse, never silently fall back to
    // the pa-gateway default.
    const c1 = await gw.runSubcommand(['deploy', '--name'], deps);
    assert.equal(c1, 2, 'a dangling --name refuses with exit 2');
    assert.equal(stub.calls.length, 0, 'a dangling --name must refuse before ANY wrangler call');
    // A value that is itself a flag must refuse (it would otherwise be parsed
    // as the worker name).
    const c2 = await gw.runSubcommand(['deploy', '--name', '--app-cert'], deps);
    assert.equal(c2, 2, 'a --prefixed --name value refuses with exit 2');
    assert.equal(stub.calls.length, 0);
    // keys never makes wrangler calls anyway; a stray argument is a typo and
    // must refuse instead of being ignored.
    const c3 = await gw.runSubcommand(['keys', 'extra'], deps);
    assert.equal(c3, 2, 'keys refuses a stray argument with exit 2');
    assert.equal(stub.calls.length, 0);
    // Regression (2026-11-18 live deploy): a value belongs to its flag — a
    // multi-flag deploy must parse past its values, never throw
    // "unknown deploy option" on the first flag's value.
    let multiParseError = '';
    try {
      await gw.runSubcommand(['deploy', '--name', 'pa-gateway', '--app-package', 'com.exampleterm11.voiceinbox'], deps);
    } catch (err) {
      multiParseError = String((err && err.message) || err);
    }
    assert.ok(
      !/unknown deploy option/.test(multiParseError),
      `a multi-flag deploy must parse past its values (got: ${multiParseError})`,
    );
    rmSync(world.paHome, { recursive: true, force: true });
    rmSync(world.relayDir, { recursive: true, force: true });
  });
});

// --- 9. deploy ordering: persist pass-public.json only after the secret put -----

test('deploy persists pass-public.json only after PASS_SIGNING_JWK is stored', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeWorld({
      withSecrets: {
        CF_RELAY_API_TOKEN: FAKE_TOKEN,
        CF_RELAY_ACCOUNT_ID: FAKE_ACCOUNT,
        GOOGLE_SSO_CLIENT_ID: 'cid.apps.googleusercontent.com',
        GOOGLE_SSO_CLIENT_SECRET: 'fake-client-secret',
      },
    });
    const handlers = {
      whoami: () => ({ code: 0, stdout: `You are logged in with an API Token, associated with the account ${FAKE_ACCOUNT}\n`, stderr: '' }),
      'kv namespace create': () => ({ code: 0, stdout: 'created', stderr: '' }),
      'kv namespace list': () => ({ code: 0, stdout: JSON.stringify([{ id: FAKE_NS, title: 'pa-gateway-directory' }]), stderr: '' }),
      deploy: () => ({ code: 0, stdout: `Deployed pa-gateway triggers off https://pa-gateway.example.workers.dev`, stderr: '' }),
    };
    const passPublicPath = join(world.paHome, 'voice-inbox', 'gateway', 'pass-public.json');

    // Run 1: the PASS_SIGNING_JWK put fails — nothing may persist the key.
    const failing = makeStub({ handlers, failSecret: 'PASS_SIGNING_JWK' });
    const code1 = await gw.runSubcommand(
      ['deploy'],
      { runWrangler: failing.stub, paHome: () => world.paHome, relayDir: world.relayDir, log: () => {}, fetchFn: async () => ({ ok: true, text: async () => '{"ok":true}' }) }
    );
    assert.notEqual(code1, 0, 'a failed PASS_SIGNING_JWK put must fail the deploy');
    assert.equal(existsSync(passPublicPath), false, 'pass-public.json must not exist after the failed put');

    // Run 2: everything succeeds — the key persists.
    const ok = makeStub({ handlers });
    const code2 = await gw.runSubcommand(
      ['deploy'],
      { runWrangler: ok.stub, paHome: () => world.paHome, relayDir: world.relayDir, log: () => {}, fetchFn: async () => ({ ok: true, text: async () => '{"ok":true}' }) }
    );
    assert.equal(code2, 0);
    assert.equal(existsSync(passPublicPath), true, 'pass-public.json must exist after the successful put');
    const pub = JSON.parse(readFileSync(passPublicPath, 'utf8'));
    assert.ok(pub.current);
    assert.equal(pub.keys.length, 1);
    assert.equal(pub.keys[0].kid, pub.current);
    const jwkLine = pub.keys[0];
    assert.deepEqual(Object.keys(jwkLine), ['kid', 'kty', 'crv', 'x', 'y']);
    // the live config was written with the same kid
    const liveText = readFileSync(join(world.relayDir, 'wrangler.gateway.toml'), 'utf8');
    assert.ok(liveText.includes(`PASS_KID = "${pub.current}"`));
    // the stored secret put received a private JWK carrying the kid
    const jwkPut = ok.calls.find((c) => c.args[0] === 'secret' && c.args[2] === 'PASS_SIGNING_JWK');
    assert.ok(jwkPut, 'PASS_SIGNING_JWK must be put');
    const privJwk = JSON.parse(jwkPut.opts.stdinData.trim());
    assert.equal(privJwk.kty, 'EC');
    assert.equal(privJwk.crv, 'P-256');
    assert.equal(privJwk.kid, pub.current);
    assert.ok(privJwk.d, 'the stored JWK must be the private half');
    rmSync(world.paHome, { recursive: true, force: true });
    rmSync(world.relayDir, { recursive: true, force: true });
  });
});

// --- 9b. deploy sequencing: the live config must exist BEFORE the kv namespace
// calls (live-deploy 2026-11-18: wrangler refused `kv namespace create` with
// ENOENT because the ONLY writer of relay/wrangler.gateway.toml ran at step 7,
// after the namespace calls at step 3). ------------------------------------------

const DEPLOY_WORLD_SECRETS = {
  CF_RELAY_API_TOKEN: FAKE_TOKEN,
  CF_RELAY_ACCOUNT_ID: FAKE_ACCOUNT,
  GOOGLE_SSO_CLIENT_ID: 'cid.apps.googleusercontent.com',
  GOOGLE_SSO_CLIENT_SECRET: 'fake-client-secret',
};

const DEPLOY_HANDLERS = (probe = null) => ({
  whoami: () => ({ code: 0, stdout: `You are logged in with an API Token, associated with the account ${FAKE_ACCOUNT}\n`, stderr: '' }),
  'kv namespace create': () => {
    // THE can-fail probe: read at the INSTANT wrangler would read the config.
    // On the unfixed code the only writer runs at step 7, so this is false.
    if (probe) probe.liveConfigExisted = existsSync(join(probe.relayDir, 'wrangler.gateway.toml'));
    return { code: 0, stdout: 'created', stderr: '' };
  },
  'kv namespace list': () => ({ code: 0, stdout: JSON.stringify([{ id: FAKE_NS, title: 'pa-gateway-directory' }]), stderr: '' }),
  deploy: () => ({ code: 0, stdout: `Deployed pa-gateway triggers off https://pa-gateway.example.workers.dev`, stderr: '' }),
});

/** One stubbed full deploy over a fresh world; returns the run's code + stub. */
async function runStubbedDeploy(probe = null) {
  const world = makeWorld({ withSecrets: DEPLOY_WORLD_SECRETS });
  if (probe) probe.relayDir = world.relayDir;
  const ok = makeStub({ handlers: DEPLOY_HANDLERS(probe) });
  let code;
  try {
    code = await gw.runSubcommand(
      ['deploy'],
      { runWrangler: ok.stub, paHome: () => world.paHome, relayDir: world.relayDir, log: () => {}, fetchFn: async () => ({ ok: true, text: async () => '{"ok":true}' }) }
    );
  } catch (err) {
    rmSync(world.paHome, { recursive: true, force: true });
    rmSync(world.relayDir, { recursive: true, force: true });
    throw err;
  }
  return { world, ok, code };
}

test('deploy writes the live config BEFORE the kv namespace create call (live-deploy 2026-11-18 ENOENT)', async () => {
  await withoutCfProcessEnv(async () => {
    const probe = {};
    const { world, ok, code } = await runStubbedDeploy(probe);
    try {
      assert.equal(code, 0);
      const createCall = ok.calls.find((c) => c.args[0] === 'kv' && c.args[1] === 'namespace' && c.args[2] === 'create');
      assert.ok(createCall, 'the kv namespace create call must have happened');
      assert.equal(
        probe.liveConfigExisted,
        true,
        'relay/wrangler.gateway.toml must exist by the time kv namespace create runs — wrangler refuses any --config call against a missing file (live-deploy 2026-11-18 ENOENT)',
      );
    } finally {
      rmSync(world.paHome, { recursive: true, force: true });
      rmSync(world.relayDir, { recursive: true, force: true });
    }
  });
});

test('deploy rewrites the live config with the REAL namespace id after step 3', async () => {
  await withoutCfProcessEnv(async () => {
    const { world, ok, code } = await runStubbedDeploy();
    try {
      assert.equal(code, 0);
      const createCall = ok.calls.find((c) => c.args[0] === 'kv' && c.args[1] === 'namespace' && c.args[2] === 'create');
      assert.ok(createCall, 'the kv namespace create call must have happened');
      const liveText = readFileSync(join(world.relayDir, 'wrangler.gateway.toml'), 'utf8');
      assert.ok(
        liveText.includes(`id = "${FAKE_NS}"`),
        'the live config must carry the real namespace id after the run (the post-nsId rewrite happened)',
      );
    } finally {
      rmSync(world.paHome, { recursive: true, force: true });
      rmSync(world.relayDir, { recursive: true, force: true });
    }
  });
});

// --- 10. unenrol: the exact three-call contract ---------------------------------

test('unenrol runs the exact call sequence and never touches local state', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeWorld({
      withSecrets: { CF_RELAY_API_TOKEN: FAKE_TOKEN, CF_RELAY_ACCOUNT_ID: FAKE_ACCOUNT },
      withLiveConfig: LIVE_CONFIG_TWO_ENTRY,
    });
    const passPublicPath = join(world.paHome, 'voice-inbox', 'gateway', 'pass-public.json');
    writeFileSync(passPublicPath, '{"v":1,"current":"k-1","keys":[]}\n');
    const passPublicBefore = readFileSync(passPublicPath, 'utf8');
    const secretsBefore = readFileSync(world.secretsPath, 'utf8');
    const indexJson = twoEntryIndexJson();

    const deps = (stub, log = () => {}) => ({
      runWrangler: stub,
      paHome: () => world.paHome,
      relayDir: world.relayDir,
      log,
      fetchFn: async () => { throw new Error('unused'); },
    });

    // (a) happy path: get -> put (without the entry) -> delete desc:<id>
    const ok = makeStub({ handlers: { 'kv key get instances': () => ({ code: 0, stdout: indexJson, stderr: '' }) } });
    const logs = [];
    const codeA = await gw.runSubcommand(['unenrol', '--instance', 'work-mac'], deps(ok.stub, (l) => logs.push(String(l))));
    assert.equal(codeA, 0);
    assert.equal(ok.calls.length, 3, 'exactly three wrangler calls');
    const [get, put, del] = ok.calls;
    assert.deepEqual(get.args, ['kv', 'key', 'get', 'instances', '--namespace-id', FAKE_NS, '--remote', '--config', 'wrangler.gateway.toml']);
    assert.deepEqual(get.opts, {
      authEnv: { CLOUDFLARE_API_TOKEN: FAKE_TOKEN, CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT },
      useLiveConfig: false,
    });
    assert.deepEqual(put.args, ['kv', 'key', 'put', 'instances', put.args[4], '--namespace-id', FAKE_NS, '--remote', '--config', 'wrangler.gateway.toml']);
    const putIndex = JSON.parse(put.args[4]);
    assert.equal(putIndex.instances.length, 1);
    assert.equal(putIndex.instances[0].instance_id, 'alpha-01');
    assert.deepEqual(
      putIndex.instances[0],
      JSON.parse(indexJson).instances[0],
      'the surviving entry rides the put deep-equal (origins, owner, hash)'
    );
    assert.ok(!put.args[4].includes('work-mac'), 'the put must lack work-mac');
    assert.deepEqual(del.args, ['kv', 'key', 'delete', 'desc:work-mac', '--namespace-id', FAKE_NS, '--remote', '--config', 'wrangler.gateway.toml']);
    assert.ok(
      logs.includes('unenrol done: work-mac (enrol token revoked; removed from every directory)'),
      `log must carry the exact done line; got:\n${logs.join('\n')}`
    );
    assert.equal(
      logs.filter((l) => l.startsWith('next: on that machine remove the gateway')).length,
      1,
      'exactly one next: line'
    );

    // (b) unknown instance present-or-absent index: get then delete, no put, exit 1
    const absent = makeStub({ handlers: { 'kv key get instances': () => ({ code: 0, stdout: indexJson, stderr: '' }) } });
    const logsB = [];
    const codeB = await gw.runSubcommand(['unenrol', '--instance', 'nope-mac'], deps(absent.stub, (l) => logsB.push(String(l))));
    assert.equal(codeB, 1);
    assert.equal(absent.calls.length, 2);
    assert.equal(absent.calls[0].args[2], 'get');
    assert.equal(absent.calls[1].args[3], 'desc:nope-mac');
    assert.equal(
      absent.calls.filter((c) => c.args[0] === 'kv' && c.args[1] === 'key' && c.args[2] === 'put').length,
      0,
      'no put on the not-enrolled path'
    );
    assert.ok(
      logsB.includes('unenrol: "nope-mac" was not enrolled (index unchanged; any stale desc:nope-mac deleted)'),
      `exact not-enrolled message; got:\n${logsB.join('\n')}`
    );

    // (b2) a "not found" answer at the get is the no-index path: same shape
    const noIndex = makeStub({ handlers: { 'kv key get instances': () => ({ code: 1, stdout: '', stderr: 'key not found' }) } });
    const codeB2 = await gw.runSubcommand(['unenrol', '--instance', 'nope-mac'], deps(noIndex.stub));
    assert.equal(codeB2, 1);
    assert.equal(noIndex.calls.length, 2);

    // (c) an invalid instance id exits 2 with ZERO wrangler calls
    const zero = makeStub({});
    const codeC = await gw.runSubcommand(['unenrol', '--instance', 'A'], deps(zero.stub));
    assert.equal(codeC, 2);
    assert.equal(zero.calls.length, 0);

    // (d) a failing put stops before the delete
    const failingPut = makeStub({
      handlers: {
        'kv key get instances': () => ({ code: 0, stdout: indexJson, stderr: '' }),
        'kv key put instances': () => ({ code: 1, stdout: '', stderr: 'boom' }),
      },
    });
    const codeD = await gw.runSubcommand(['unenrol', '--instance', 'work-mac'], deps(failingPut.stub));
    assert.equal(codeD, 1);
    assert.equal(
      failingPut.calls.filter((c) => c.args[0] === 'kv' && c.args[1] === 'key' && c.args[2] === 'delete').length,
      0,
      'the delete must not run after a failed index put'
    );

    // (e) local state untouched
    assert.equal(readFileSync(passPublicPath, 'utf8'), passPublicBefore);
    assert.equal(readFileSync(world.secretsPath, 'utf8'), secretsBefore);

    rmSync(world.paHome, { recursive: true, force: true });
    rmSync(world.relayDir, { recursive: true, force: true });
  });
});

// --- 11. enrol owner flags (DP-5(c)) ---------------------------------------------

test('enrol --owner flags and the local-delivery precheck', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeWorld({
      withSecrets: { CF_RELAY_API_TOKEN: FAKE_TOKEN, CF_RELAY_ACCOUNT_ID: FAKE_ACCOUNT },
      withLiveConfig: LIVE_CONFIG_TWO_ENTRY,
    });
    const deps = (stub, log = () => {}) => ({
      runWrangler: stub,
      paHome: () => world.paHome,
      relayDir: world.relayDir,
      log,
      fetchFn: async () => { throw new Error('unused'); },
    });
    const existingEntry = {
      instance_id: 'work-lap',
      enrol_sha256: 'e'.repeat(64),
      enrolled_at: '2026-11-19T09:00:00.000Z',
      origins: ['https://old.example'],
      owner: 'exampleterm11@example.com',
    };
    const servingIndex = () =>
      JSON.stringify({ v: 1, instances: [existingEntry, JSON.parse(twoEntryIndexJson()).instances[0]] });

    // full enrol without --owner: exact message, zero calls
    const noOwner = makeStub({});
    const logsNoOwner = [];
    const c1 = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--origin', 'https://a.example'],
      deps(noOwner.stub, (l) => logsNoOwner.push(String(l)))
    );
    assert.equal(c1, 2);
    assert.equal(noOwner.calls.length, 0);
    assert.ok(
      logsNoOwner.includes('enrol needs --owner <email>: the identity that sees this instance through the owner link (SPEC contract 4)'),
      `exact missing-owner message; got:\n${logsNoOwner.join('\n')}`
    );

    // full enrol with --out: exactly get+put, owner lowercased into the index,
    // the masked token in the final line equals maskSecret of the file token
    const outFile = join(world.paHome, 'for-another-machine.txt');
    const happy = makeStub({
      handlers: { 'kv key get instances': () => ({ code: 0, stdout: servingIndex(), stderr: '' }) },
    });
    const logsHappy = [];
    const c2 = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--owner', 'exampleterm11@Example.com', '--origin', 'https://a.example', '--out', outFile],
      deps(happy.stub, (l) => logsHappy.push(String(l)))
    );
    assert.equal(c2, 0);
    assert.deepEqual(
      happy.calls.map((c) => `${c.args[0]} ${c.args[1]} ${c.args[2]}`),
      ['kv key get', 'kv key put']
    );
    const putCall = happy.calls[1];
    const putIndex = JSON.parse(putCall.args[4]);
    const stored = putIndex.instances.find((e) => e.instance_id === 'work-lap');
    assert.equal(stored.owner, 'exampleterm11@example.com');
    const fileText = readFileSync(outFile, 'utf8');
    const fileToken = parseSecretsValue(fileText, ENROL_SECRET_KEY);
    assert.ok(fileText === `${ENROL_SECRET_KEY}=${fileToken}\n`, 'the --out file holds exactly the enrol line');
    assert.equal(
      logsHappy[logsHappy.length - 1],
      `enrol done: work-lap owner=exampleterm11@example.com origins=https://a.example token=${maskSecret(fileToken)}`,
      'final line pins id, owner, origins and the masked token'
    );
    const secretsAfterHappy = readFileSync(world.secretsPath, 'utf8');
    assert.equal(parseSecretsValue(secretsAfterHappy, ENROL_SECRET_KEY), null, '--out enrol writes nothing to secrets.env');

    // --owner nope: exit 2
    const badOwner = makeStub({});
    const logsBad = [];
    const c3 = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--owner', 'nope', '--origin', 'https://a.example', '--out', outFile],
      deps(badOwner.stub, (l) => logsBad.push(String(l)))
    );
    assert.equal(c3, 2);
    assert.ok(logsBad.includes('--owner is not an email: nope'));

    // --origins-only refuses --owner
    const combo = makeStub({});
    const logsCombo = [];
    const c4 = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--origins-only', '--owner', 'a@b.c', '--origin', 'https://a.example'],
      deps(combo.stub, (l) => logsCombo.push(String(l)))
    );
    assert.equal(c4, 2);
    assert.equal(combo.calls.length, 0);
    assert.ok(
      logsCombo.includes('--owner cannot be combined with --origins-only: the owner changes only through a full enrol')
    );

    // --rotate is meaningless with --origins-only (no token is written or
    // rotated on that path): refused, zero calls — RECHECK-1 (WP-07 finding 3a)
    const rotOO = makeStub({});
    const logsRotOO = [];
    const c4b = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--origins-only', '--rotate', '--origin', 'https://a.example'],
      deps(rotOO.stub, (l) => logsRotOO.push(String(l)))
    );
    assert.equal(c4b, 2);
    assert.equal(rotOO.calls.length, 0, '--origins-only --rotate must refuse before ANY wrangler call');
    assert.ok(
      logsRotOO.includes('--rotate cannot be combined with --origins-only: there is no token to rotate (origins-only writes none)'),
      `exact origins-only/rotate refusal; got:\n${logsRotOO.join('\n')}`
    );

    // --origins-only keeps owner + token hash + enrolled_at; writes no token anywhere
    const originsOnly = makeStub({
      handlers: { 'kv key get instances': () => ({ code: 0, stdout: servingIndex(), stderr: '' }) },
    });
    const secretsBeforeOO = readFileSync(world.secretsPath, 'utf8');
    const c5 = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--origins-only', '--origin', 'https://new.example'],
      deps(originsOnly.stub)
    );
    assert.equal(c5, 0);
    const ooPut = originsOnly.calls.find((c) => c.args[2] === 'put');
    const ooIndex = JSON.parse(ooPut.args[4]);
    const ooEntry = ooIndex.instances.find((e) => e.instance_id === 'work-lap');
    assert.equal(ooEntry.owner, 'exampleterm11@example.com', 'owner kept');
    assert.equal(ooEntry.enrol_sha256, 'e'.repeat(64), 'token hash kept');
    assert.equal(ooEntry.enrolled_at, '2026-11-19T09:00:00.000Z', 'enrolled_at kept');
    assert.deepEqual(ooEntry.origins, ['https://new.example']);
    assert.equal(readFileSync(world.secretsPath, 'utf8'), secretsBeforeOO, 'secrets.env untouched by --origins-only');
    assert.equal(existsSync(outFile), true, '--origins-only never writes an --out file');
    assert.equal(parseSecretsValue(readFileSync(outFile, 'utf8'), ENROL_SECRET_KEY), fileToken, '--out file untouched');

    // re-enrol without --out over an existing local token, no --rotate: exact precheck, ZERO calls
    let secretsText = readFileSync(world.secretsPath, 'utf8');
    secretsText = appendToSecretsEnv(secretsText, ENROL_SECRET_KEY, 'prior-token-value');
    writeFileSync(world.secretsPath, secretsText);
    const precheck = makeStub({
      handlers: { 'kv key get instances': () => ({ code: 0, stdout: servingIndex(), stderr: '' }) },
    });
    const logsPre = [];
    const c6 = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--owner', 'exampleterm11@example.com', '--origin', 'https://a.example'],
      deps(precheck.stub, (l) => logsPre.push(String(l)))
    );
    assert.equal(c6, 2);
    assert.equal(precheck.calls.length, 0, 'the precheck must refuse before ANY wrangler call');
    assert.ok(
      logsPre.includes(`PA_GATEWAY_ENROL_TOKEN already exists in ${world.secretsPath} — rerun with --rotate (or --out for another machine); nothing was written`),
      `exact precheck message; got:\n${logsPre.join('\n')}`
    );

    // --rotate with no --out rewrites exactly one line with the NEW token
    const rotate = makeStub({
      handlers: { 'kv key get instances': () => ({ code: 0, stdout: servingIndex(), stderr: '' }) },
    });
    const logsRot = [];
    const c7 = await gw.runSubcommand(
      ['enrol', '--instance', 'work-lap', '--owner', 'exampleterm11@example.com', '--origin', 'https://a.example', '--rotate'],
      deps(rotate.stub, (l) => logsRot.push(String(l)))
    );
    assert.equal(c7, 0);
    const rotText = readFileSync(world.secretsPath, 'utf8');
    const rotLines = rotText.split('\n').filter((l) => l.startsWith(`${ENROL_SECRET_KEY}=`));
    assert.equal(rotLines.length, 1, 'exactly one enrol-token line after --rotate');
    const newToken = parseSecretsValue(rotText, ENROL_SECRET_KEY);
    assert.notEqual(newToken, 'prior-token-value');
    const rotPut = rotate.calls.find((c) => c.args[2] === 'put');
    const rotIndex = JSON.parse(rotPut.args[4]);
    assert.equal(
      rotIndex.instances.find((e) => e.instance_id === 'work-lap').enrol_sha256,
      sha256Hex(newToken),
      'the index hash is the NEW token hash'
    );
    assert.ok(
      logsRot.some((l) => l === `enrol done: work-lap owner=exampleterm11@example.com origins=https://a.example token=${maskSecret(newToken)}`)
    );

    rmSync(world.paHome, { recursive: true, force: true });
    rmSync(world.relayDir, { recursive: true, force: true });
  });
});

// --- helpers sanity: the test world builders themselves --------------------------

test('resolveWranglerAuth maps the temp secrets pair to the child env (fixture sanity)', () => {
  const auth = resolveWranglerAuth({
    env: {},
    secretsEnvText: `CF_RELAY_API_TOKEN=${FAKE_TOKEN}\nCF_RELAY_ACCOUNT_ID=${FAKE_ACCOUNT}\n`,
  });
  assert.equal(auth.mode, 'token');
  assert.deepEqual(auth.authEnv, { CLOUDFLARE_API_TOKEN: FAKE_TOKEN, CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT });
});
