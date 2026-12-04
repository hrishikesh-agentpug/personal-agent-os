#!/usr/bin/env node
/**
 * gateway_setup.mjs — deploy and operate the cloud gateway Worker
 * (cloud-gateway wave WP-07; SPEC contracts 3, 5, 15 + the DP-5 amendment).
 *
 * Subcommands: deploy | enrol | unenrol | keys | rotate-key. Everything runs
 * through `runSubcommand(argv, deps)` — the test seam (deps = { runWrangler,
 * paHome, relayDir, log, fetchFn }) — so tests drive the real flow with a
 * recording runWrangler stub and never touch a Cloudflare account. The real
 * runWrangler comes from ./relay_setup.mjs and is used with
 * `useLiveConfig: false` plus an explicit `--config wrangler.gateway.toml`
 * (wrangler runs with cwd = relay/), so this file carries no process spawning
 * of its own.
 *
 * State:
 *   - relay/wrangler.gateway.toml          live config (gitignored), written by deploy
 *   - <PA_HOME>/voice-inbox/gateway/pass-public.json   public key halves only
 *   - <PA_HOME>/voice-inbox/gateway/state.json         which secrets were already put
 *   - <PA_HOME>/secrets.env                enrol token, GOOGLE_SSO_* values
 *
 * The private signing key NEVER touches disk: it is generated in memory and
 * handed to `secret put` only. Every persisted artifact is written AFTER the
 * matching `secret put` succeeded (persist-after-put), so a run that dies in
 * between leaves the next run regenerating and putting again — never a home
 * that believes the Worker holds a key it was never given.
 *
 * Public-scrub: no personal, account, or deployment ids in this file.
 */

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  appendToSecretsEnv,
  classifyTokenAuth,
  humanizeWranglerError,
  maskSecret,
  parseDeployUrl,
  parseSecretsValue,
  parseTomlStringField,
  resolveWranglerAuth,
  runWrangler,
} from './relay_setup.mjs';
import {
  ENROL_SECRET_KEY,
  INSTANCE_ID_RE,
  b64urlEncode,
  isLowercaseEmail,
  normalizeOrigin,
} from '../relay/gateway-protocol.js';

const PKG_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_RELAY_DIR = join(PKG_DIR, 'relay');
const GATEWAY_CONFIG_NAME = 'wrangler.gateway.toml';
const GATEWAY_EXAMPLE_NAME = 'wrangler.gateway.toml.example';
const RELAY_CONFIG_NAME = 'wrangler.toml';
const DEFAULT_GATEWAY_NAME = 'pa-gateway'; // DP-1, decided 2026-11-17
const FORBIDDEN_RELAY_NAME = 'voice-inbox-relay';
const PASS_PUBLIC_NAME = 'pass-public.json';
const GATEWAY_STATE_NAME = 'state.json';
const CLIENT_ID_KEY = 'GOOGLE_SSO_CLIENT_ID';
const CLIENT_SECRET_KEY = 'GOOGLE_SSO_CLIENT_SECRET';
const MAX_PASS_KEYS = 4;
const MAX_ORIGINS = 4;
const ORIGIN_RULE = 'an https origin (http only for 127.0.0.1 or localhost), no path';

const USAGE = `voice-inbox gateway — deploy and operate the cloud gateway Worker.

Usage:
  node scripts/gateway_setup.mjs deploy [--name <worker>] [--app-package <pkg>] [--app-cert <sha256 colon-hex>]
  node scripts/gateway_setup.mjs enrol --instance <id> --owner <email> --origin <o> [--origin <o>...] [--out <file>] [--rotate]
  node scripts/gateway_setup.mjs enrol --instance <id> --origins-only --origin <o> [--origin <o>...]
  node scripts/gateway_setup.mjs unenrol --instance <id>
  node scripts/gateway_setup.mjs keys
  node scripts/gateway_setup.mjs rotate-key
  node scripts/gateway_setup.mjs --help

The gateway is the sign-in broker for every voice-inbox instance (SPEC
contract 5). Its enrol index (origins pin + owner link) is written ONLY from
the personal home, by this script.

  deploy      generates the signing key (public half only is kept locally),
              writes relay/wrangler.gateway.toml, deploys, stores the Worker
              secrets, and waits for /healthz
  enrol       pins an instance's origins (and its owner, on a full enrol) in
              the directory index and hands out the enrol token
  unenrol     revokes an instance: the index write comes first, then the
              stale descriptor is deleted
  keys        prints pass-public.json as the voice_inbox.gateway.pass_keys YAML
  rotate-key  new signing key: put secret, redeploy, then persist locally
`;

class GatewayError extends Error {
  constructor(message, { detail = '', exitCode = 1 } = {}) {
    super(message);
    this.detail = detail;
    this.exitCode = exitCode;
  }
}

// --- Small pure helpers -------------------------------------------------------

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

function readIfExists(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function tailLines(text, max = 10) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  return lines.slice(-max).join('\n');
}

/**
 * Generates the live gateway config from the tracked example: fills the
 * worker name, the KV namespace id, and the four [vars] values; every other
 * line stays byte-identical. The [^\r\n] character class keeps CRLF example
 * files on their original line endings for the replaced lines (same rule as
 * buildLiveConfig in relay_setup.mjs).
 */
export function buildGatewayLiveConfig(
  exampleText,
  { name, kvId, clientId, passKid, appPackage, appCertSha256 }
) {
  const text = String(exampleText ?? '');
  const required = [/^name[ \t]*=/m, /^id[ \t]*=/m, /^GOOGLE_CLIENT_ID[ \t]*=/m, /^PASS_KID[ \t]*=/m, /^APP_PACKAGE[ \t]*=/m, /^APP_CERT_SHA256[ \t]*=/m];
  if (required.some((re) => !re.test(text))) {
    throw new Error(
      'gateway template is unusable: relay/wrangler.gateway.toml.example is missing one of the name/id/[vars] lines'
    );
  }
  let out = text.replace(/^name[ \t]*=[^\r\n]*/m, `name = "${name}"`);
  out = out.replace(/^id[ \t]*=[^\r\n]*/m, `id = "${kvId}"`);
  out = out.replace(/^GOOGLE_CLIENT_ID[ \t]*=[^\r\n]*/m, `GOOGLE_CLIENT_ID = "${clientId}"`);
  out = out.replace(/^PASS_KID[ \t]*=[^\r\n]*/m, `PASS_KID = "${passKid}"`);
  out = out.replace(/^APP_PACKAGE[ \t]*=[^\r\n]*/m, `APP_PACKAGE = "${appPackage}"`);
  out = out.replace(/^APP_CERT_SHA256[ \t]*=[^\r\n]*/m, `APP_CERT_SHA256 = "${appCertSha256}"`);
  return out;
}

/** Parses wrangler's `kv namespace list` JSON output into [{id, title}]. */
export function parseKvNamespaceList(stdout) {
  const text = String(stdout ?? '');
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((e) => e && typeof e === 'object' && typeof e.id === 'string' && typeof e.title === 'string')
    .map((e) => ({ id: e.id, title: e.title }));
}

/**
 * The directory namespace: title `<workerName>-directory` first, then a plain
 * `directory`, else null (the caller fails naming the titles found).
 */
export function pickKvNamespace(list, workerName) {
  const exact = (list ?? []).find((n) => n.title === `${workerName}-directory`);
  if (exact) return exact.id;
  const generic = (list ?? []).find((n) => n.title === 'directory');
  return generic ? generic.id : null;
}

// --- The enrol index (SPEC contract 3; DP-5(c): owner lives ONLY here) ---------

function serializeIndex(entries) {
  const sorted = [...entries].sort((a, b) =>
    a.instance_id < b.instance_id ? -1 : a.instance_id > b.instance_id ? 1 : 0
  );
  return JSON.stringify({ v: 1, instances: sorted });
}

function parseIndexText(indexJsonOrNull) {
  if (indexJsonOrNull === null || indexJsonOrNull === undefined || indexJsonOrNull === '') return [];
  let parsed;
  try {
    parsed = JSON.parse(String(indexJsonOrNull));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.instances)) return null;
  return parsed.instances;
}

function entryOf(entries, instanceId) {
  return entries.find((e) => e && typeof e === 'object' && e.instance_id === instanceId) ?? null;
}

/**
 * Adds or replaces one entry. `origins` must be 1..4 strings (already
 * normalizeOrigin-normalized, deduplicated); `owner` must pass
 * isLowercaseEmail — the owner link has no other writer than this flag
 * (SPEC contract 3, DP-5(c)). Returns the new canonical index JSON string.
 */
export function upsertEnrolIndex(indexJsonOrNull, instanceId, sha256HexValue, nowIso, origins, owner) {
  const list = Array.isArray(origins) ? origins.filter((o) => typeof o === 'string') : null;
  if (!list || list.length < 1 || list.length > MAX_ORIGINS) {
    throw new Error(`origins must be 1..${MAX_ORIGINS} normalized origins (got ${Array.isArray(origins) ? origins.length : typeof origins})`);
  }
  if (!isLowercaseEmail(owner)) {
    throw new Error(`owner must be a lowercase email (isLowercaseEmail), got ${JSON.stringify(owner)}`);
  }
  const entries = parseIndexText(indexJsonOrNull);
  if (entries === null) throw new Error('corrupt enrol index: not a {"v":1,"instances":[...]} JSON document');
  const entry = { instance_id: instanceId, enrol_sha256: String(sha256HexValue), enrolled_at: nowIso, origins: [...list], owner };
  const existing = entryOf(entries, instanceId);
  const next = existing ? entries.map((e) => (e === existing ? entry : e)) : [...entries, entry];
  return serializeIndex(next);
}

/** Replaces ONLY the origins of an existing entry; hash, timestamp and owner stay. */
export function setEnrolOrigins(indexJson, instanceId, origins) {
  const list = Array.isArray(origins) ? origins.filter((o) => typeof o === 'string') : [];
  if (list.length < 1 || list.length > MAX_ORIGINS) {
    throw new Error(`origins must be 1..${MAX_ORIGINS} normalized origins`);
  }
  const entries = parseIndexText(indexJson);
  if (entries === null) throw new Error(`not enrolled: ${instanceId}`);
  const existing = entryOf(entries, instanceId);
  if (!existing) throw new Error(`not enrolled: ${instanceId}`);
  const next = entries.map((e) => (e === existing ? { ...e, origins: [...list] } : e));
  return serializeIndex(next);
}

/** Drops one entry, keeps every other unchanged; unknown id or corrupt index throws. */
export function removeFromEnrolIndex(indexJson, instanceId) {
  const entries = parseIndexText(indexJson);
  if (entries === null) throw new Error(`not enrolled: ${instanceId}`);
  const existing = entryOf(entries, instanceId);
  if (!existing) throw new Error(`not enrolled: ${instanceId}`);
  return serializeIndex(entries.filter((e) => e !== existing));
}

/** `k-YYYYMMDD-xxxx` (UTC date + the given 4 hex chars). */
export function newKid(now, randomHex4) {
  const y = String(now.getUTCFullYear()).padStart(4, '0');
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `k-${y}${m}${d}-${randomHex4}`;
}

/** Comma-joined sha256_cert_fingerprints from a vi assetlinks.json document. */
export function readAssetlinksFingerprints(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ''));
  } catch {
    return '';
  }
  if (!Array.isArray(parsed)) return '';
  for (const entry of parsed) {
    const target = entry && typeof entry === 'object' ? entry.target : null;
    const fps = target && typeof target === 'object' ? target.sha256_cert_fingerprints : null;
    if (Array.isArray(fps) && fps.every((f) => typeof f === 'string')) return fps.join(',');
  }
  return '';
}

/**
 * Deploy's first gate (SPEC risk 20): refuse every name that belongs to a
 * relay Worker — the literal voice-inbox-relay, the name in
 * relay/wrangler.toml, and the name of every relay/wrangler.<n>.toml except
 * wrangler.gateway.toml. A typo here would replace a live relay Worker.
 */
export function assertGatewayName(name, relayDir) {
  const forbidden = new Set([FORBIDDEN_RELAY_NAME]);
  const configText = readIfExists(join(relayDir, RELAY_CONFIG_NAME));
  if (configText !== null) {
    const parsed = parseTomlStringField(configText, 'name');
    if (parsed) forbidden.add(parsed);
  }
  let entries = [];
  try {
    entries = readdirSync(relayDir);
  } catch {
    entries = [];
  }
  for (const file of entries) {
    if (!/^wrangler\..+\.toml$/.test(file) || file === GATEWAY_CONFIG_NAME) continue;
    const text = readIfExists(join(relayDir, file));
    const parsed = text === null ? null : parseTomlStringField(text, 'name');
    if (parsed) forbidden.add(parsed);
  }
  if (forbidden.has(name)) {
    throw new GatewayError(`refusing to deploy the gateway as "${name}": that is a relay Worker`, {
      exitCode: 2,
    });
  }
}

// --- Shared command plumbing ---------------------------------------------------

function paHomeDir() {
  return process.env.PA_HOME || join(homedir(), '.pa');
}

function gatewayDirOf(deps) {
  return join(deps.paHome(), 'voice-inbox', 'gateway');
}

function passPublicPathOf(deps) {
  return join(gatewayDirOf(deps), PASS_PUBLIC_NAME);
}

function gatewayStatePathOf(deps) {
  return join(gatewayDirOf(deps), GATEWAY_STATE_NAME);
}

function secretsPathOf(deps) {
  return join(deps.paHome(), 'secrets.env');
}

function liveConfigPathOf(deps) {
  return join(deps.relayDir, GATEWAY_CONFIG_NAME);
}

/**
 * The ONE writer of relay/wrangler.gateway.toml: reads the tracked example,
 * fills the live values through buildGatewayLiveConfig, writes the live path.
 * Deploy calls it TWICE — early with a placeholder namespace id (every
 * wrangler call passes --config wrangler.gateway.toml, so the file must exist
 * before the step-3 kv namespace calls; live-deploy 2026-11-18 failed there
 * with ENOENT because step 7 was the only writer), then again with the real
 * namespace id once step 3 resolves it.
 */
function writeGatewayLiveConfig(deps, { name, kvId, clientId, passKid, appPackage, appCertSha256 }) {
  const examplePath = join(deps.relayDir, GATEWAY_EXAMPLE_NAME);
  const exampleText = readFileSync(examplePath, 'utf8');
  const liveText = buildGatewayLiveConfig(exampleText, {
    name,
    kvId,
    clientId,
    passKid,
    appPackage,
    appCertSha256,
  });
  writeFileSync(liveConfigPathOf(deps), liveText);
}

function resolveNamespaceId(deps) {
  const liveText = readIfExists(liveConfigPathOf(deps));
  const ns = liveText === null ? null : parseTomlStringField(liveText, 'id');
  if (!ns) throw new GatewayError('run deploy first', { exitCode: 1 });
  return ns;
}

/**
 * Enrol/unenrol auth: the pure resolver over the process env and the PA_HOME
 * secrets.env text. NO whoami here — the account assertion belongs to deploy
 * (SPEC WP-07: the tests' call counts cover every runWrangler call).
 */
function enrolAuthEnv(deps, secretsText) {
  const auth = resolveWranglerAuth({ env: process.env, secretsEnvText: secretsText });
  return auth.mode === 'token' ? auth.authEnv : null;
}

function failFromToolOutput(text, { hasTokenPair = false } = {}) {
  const human = humanizeWranglerError(text, { hasTokenPair });
  throw new GatewayError(
    human ?? 'A Cloudflare command failed. Fix the cause below and re-run — it continues where it stopped.',
    { detail: tailLines(text), exitCode: 1 }
  );
}

const NOT_FOUND_RE = /not found|could not find|does not exist/i;

async function putSecret(deps, authEnv, name, value, hasTokenPair) {
  const res = await deps.runWrangler(
    ['secret', 'put', name, '--config', GATEWAY_CONFIG_NAME],
    { authEnv, stdinData: `${value}\n`, useLiveConfig: false }
  );
  if (res.code !== 0) {
    throw new GatewayError(
      `secret put ${name} failed — re-run this command; it continues where it stopped (nothing believes the Worker holds ${name}).`,
      { detail: tailLines(`${res.stdout}\n${res.stderr}`), exitCode: 1 }
    );
  }
  return res;
}

function writeJsonPrivate(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort: Windows FAT/exFAT volumes ignore posix modes
  }
}

async function generatePassKey() {
  const pair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const privateJwk = await globalThis.crypto.subtle.exportKey('jwk', pair.privateKey);
  const publicJwkRaw = await globalThis.crypto.subtle.exportKey('jwk', pair.publicKey);
  const kid = newKid(new Date(), randomBytes(2).toString('hex'));
  return {
    kid,
    privateJwkText: JSON.stringify({ ...privateJwk, kid }),
    publicJwk: { kid, kty: 'EC', crv: 'P-256', x: publicJwkRaw.x, y: publicJwkRaw.y },
  };
}

// --- deploy ---------------------------------------------------------------------

function parseFlagValue(rest, flag) {
  const i = rest.indexOf(flag);
  return i === -1 ? undefined : rest[i + 1];
}

async function deployAuth(deps) {
  const secretsText = readIfExists(secretsPathOf(deps)) ?? '';
  const auth = resolveWranglerAuth({ env: process.env, secretsEnvText: secretsText });
  let authEnv = null;
  let hasTokenPair = false;
  if (auth.mode === 'token') {
    hasTokenPair = true;
    authEnv = auth.authEnv;
    const who = await deps.runWrangler(['whoami', '--config', GATEWAY_CONFIG_NAME], {
      authEnv,
      useLiveConfig: false,
    });
    const problem = classifyTokenAuth(`${who.stdout}\n${who.stderr}`, auth.accountId);
    if (problem) throw new GatewayError(problem, { detail: tailLines(`${who.stdout}\n${who.stderr}`) });
  } else {
    const login = await deps.runWrangler(['login', '--config', GATEWAY_CONFIG_NAME], {
      capture: false,
      useLiveConfig: false,
    });
    const who = await deps.runWrangler(['whoami', '--config', GATEWAY_CONFIG_NAME], {
      useLiveConfig: false,
    });
    const whoOut = `${who.stdout}\n${who.stderr}`;
    if (who.code !== 0 || /not authenticated/i.test(whoOut)) {
      throw new GatewayError(humanizeWranglerError(whoOut, { hasTokenPair }) ?? 'Not logged in to Cloudflare — re-run and log in.', {
        detail: tailLines(`${login.stderr}\n${whoOut}`),
      });
    }
  }
  return { secretsText, authEnv, hasTokenPair };
}

async function cmdDeploy(rest, deps) {
  const log = deps.log;
  const VALUE_FLAGS = ['--name', '--app-package', '--app-cert'];
  for (let i = 0; i < rest.length; i++) {
    if (!VALUE_FLAGS.includes(rest[i])) {
      throw new GatewayError(`unknown deploy option "${rest[i]}"`, { exitCode: 2 });
    }
    // A value flag must carry a value that is itself not a flag — a dangling
    // `--name` otherwise silently falls back to the pa-gateway default
    // (RECHECK-1, WP-07 finding 3b), and a `--`-prefixed value would be
    // parsed as the worker name / package / cert.
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new GatewayError(`${rest[i]} needs a value (not another option)`, { exitCode: 2 });
    }
    // The value belongs to THIS flag — the next loop iteration starts after it
    // (live-deploy regression 2026-11-18: without the skip, the value itself
    // hit the unknown-option throw on any multi-flag deploy invocation).
    i += 1;
  }
  const workerName = parseFlagValue(rest, '--name') ?? DEFAULT_GATEWAY_NAME;

  // 1. Name refusal FIRST — before auth or any wrangler call (SPEC risk 20).
  assertGatewayName(workerName, deps.relayDir);
  log(`[1/8] Name check: "${workerName}" is safe for the gateway`);

  // 1b. Live config NOW — every wrangler call passes --config wrangler.gateway.toml,
  // so the file must exist before the step-3 kv namespace calls (live-deploy
  // 2026-11-18: they ran against a missing file and wrangler refused ENOENT).
  // Placeholder namespace id and vars; step 7 rewrites with the real values.
  // The kv id must be a NON-EMPTY string — wrangler's config parser rejects an
  // empty binding id outright (live deploy 2026-11-18, second run). The
  // placeholder is never used: kv create only reads account/auth from the
  // config, and step 7 rewrites the id before deploy or any secret put.
  writeGatewayLiveConfig(deps, {
    name: workerName,
    kvId: 'placeholder-ns-id-pending-create',
    clientId: '',
    passKid: '',
    appPackage: '',
    appCertSha256: '',
  });

  // 2. Auth (token path asserts the account through whoami, as relay_setup).
  const { secretsText, authEnv, hasTokenPair } = await deployAuth(deps);
  log(`[2/8] Cloudflare authentication ready`);

  // 3. KV namespace for the directory (creating it twice is fine).
  log('[3/8] Directory KV namespace');
  const created = await deps.runWrangler(
    ['kv', 'namespace', 'create', `${workerName}-directory`, '--config', GATEWAY_CONFIG_NAME],
    { authEnv, useLiveConfig: false }
  );
  const createdOut = `${created.stdout}\n${created.stderr}`;
  if (created.code !== 0 && !/already exists/i.test(createdOut)) failFromToolOutput(createdOut, { hasTokenPair });
  if (created.code !== 0) log('      namespace already exists — reusing');
  const list = await deps.runWrangler(['kv', 'namespace', 'list', '--config', GATEWAY_CONFIG_NAME], {
    authEnv,
    useLiveConfig: false,
  });
  if (list.code !== 0) failFromToolOutput(`${list.stdout}\n${list.stderr}`, { hasTokenPair });
  const namespaces = parseKvNamespaceList(list.stdout);
  const nsId = pickKvNamespace(namespaces, workerName);
  if (!nsId) {
    throw new GatewayError(
      `could not find the directory KV namespace (titles found: ${namespaces.map((n) => n.title).join(', ') || 'none'})`,
      { detail: tailLines(list.stdout) }
    );
  }
  log(`      using namespace ${nsId}`);

  // 4. OAuth client from the local secrets (the existing client, D13).
  const clientId = parseSecretsValue(secretsText, CLIENT_ID_KEY);
  if (!clientId) {
    throw new GatewayError(
      `set GOOGLE_SSO_CLIENT_ID in ~/.pa/secrets.env (the existing OAuth client, D13)`,
      { exitCode: 1 }
    );
  }
  const clientSecret = parseSecretsValue(secretsText, CLIENT_SECRET_KEY);
  if (!clientSecret) {
    throw new GatewayError(
      `set GOOGLE_SSO_CLIENT_SECRET in ~/.pa/secrets.env (the existing OAuth client, D13)`,
      { exitCode: 1 }
    );
  }

  // 5. App cert: flag wins, else the tracked assetlinks.json, else empty.
  let appCertSha256 = parseFlagValue(rest, '--app-cert') ?? '';
  if (!appCertSha256) {
    const assetlinks = readIfExists(join(PKG_DIR, 'public', '.well-known', 'assetlinks.json'));
    if (assetlinks !== null) appCertSha256 = readAssetlinksFingerprints(assetlinks);
  }
  const appPackage = parseFlagValue(rest, '--app-package') ?? '';

  // 6. Signing key — public half only is ever kept locally.
  let passKid;
  let privateJwkText = null;
  let publicJwk = null;
  const existingPublic = readIfExists(passPublicPathOf(deps));
  if (existingPublic !== null) {
    try {
      passKid = JSON.parse(existingPublic).current;
    } catch {
      passKid = null;
    }
    if (!passKid) {
      throw new GatewayError(`${passPublicPathOf(deps)} is corrupt — fix or remove it and re-run.`, { exitCode: 1 });
    }
    log(`[6/8] Signing key: reusing the existing key (kid ${passKid})`);
  } else {
    const generated = await generatePassKey();
    passKid = generated.kid;
    privateJwkText = generated.privateJwkText;
    publicJwk = generated.publicJwk;
    log(`[6/8] Signing key: generated a new ECDSA P-256 pair (kid ${passKid}; private half never written to disk)`);
  }

  // 7. Live config + deploy.
  log('[7/8] Writing the live config and deploying (~30 s)');
  writeGatewayLiveConfig(deps, {
    name: workerName,
    kvId: nsId,
    clientId,
    passKid,
    appPackage,
    appCertSha256,
  });
  const deploy = await deps.runWrangler(['deploy', '--config', GATEWAY_CONFIG_NAME], {
    authEnv,
    useLiveConfig: false,
  });
  if (deploy.code !== 0) failFromToolOutput(`${deploy.stdout}\n${deploy.stderr}`, { hasTokenPair });
  const stableUrl = parseDeployUrl(deploy.stdout);
  if (!stableUrl) {
    throw new GatewayError(
      'The deploy succeeded but no workers.dev URL was printed. Re-run this command — it continues where it stopped.',
      { detail: tailLines(deploy.stdout) }
    );
  }

  // 8. Secrets — persist-after-put: the local artifacts are written only
  // after the matching secret put succeeded.
  log('[8/8] Storing the Worker secrets');
  await putSecret(deps, authEnv, 'GOOGLE_CLIENT_SECRET', clientSecret, hasTokenPair);
  let marker = {};
  try {
    marker = JSON.parse(readIfExists(gatewayStatePathOf(deps)) ?? '{}') ?? {};
  } catch {
    marker = {};
  }
  if (marker.hmac !== true) {
    await putSecret(deps, authEnv, 'GATEWAY_HMAC_KEY', randomBytes(32).toString('hex'), hasTokenPair);
    marker.hmac = true;
    writeJsonPrivate(gatewayStatePathOf(deps), marker);
  }
  if (marker.aes !== true) {
    await putSecret(deps, authEnv, 'HANDOFF_AES_KEY', randomBytes(32).toString('hex'), hasTokenPair);
    marker.aes = true;
    writeJsonPrivate(gatewayStatePathOf(deps), marker);
  }
  if (privateJwkText !== null) {
    await putSecret(deps, authEnv, 'PASS_SIGNING_JWK', privateJwkText, hasTokenPair);
    writeJsonPrivate(passPublicPathOf(deps), { v: 1, current: passKid, keys: [publicJwk] });
  }

  log('      Waiting for /healthz (up to 30 s)');
  const deadline = Date.now() + 30000;
  let healthy = false;
  while (Date.now() < deadline && !healthy) {
    try {
      const res = await deps.fetchFn(`${stableUrl}/healthz`, { signal: AbortSignal.timeout(5000) });
      if (res.ok && (await res.text()).includes('"ok":true')) healthy = true;
    } catch {
      // retry until the deadline
    }
    if (!healthy) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!healthy) {
    throw new GatewayError(
      'The gateway deployed but /healthz never answered {"ok":true} within 30 s. Wait a minute and re-run — everything else is already done.'
    );
  }

  log('');
  log('Deploy complete:');
  log(`  URL:       ${stableUrl}`);
  log(`  Pass kid:  ${passKid}`);
  log('  Next: node scripts/gateway_setup.mjs keys');
  log('        node scripts/gateway_setup.mjs enrol --instance <id> --owner <email> --origin <origin>');
  return 0;
}

// --- enrol -----------------------------------------------------------------------

function parseEnrolFlags(rest) {
  const flags = { origins: [], rotate: false, originsOnly: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--instance' || arg === '--owner' || arg === '--out') {
      const value = rest[++i];
      if (value === undefined) throw new GatewayError(`${arg} needs a value`, { exitCode: 2 });
      if (arg === '--instance') flags.instance = value;
      else if (arg === '--owner') flags.owner = value;
      else flags.out = value;
    } else if (arg === '--origin') {
      const value = rest[++i];
      if (value === undefined) throw new GatewayError('--origin needs a value', { exitCode: 2 });
      flags.origins.push(value);
    } else if (arg === '--rotate') {
      flags.rotate = true;
    } else if (arg === '--origins-only') {
      flags.originsOnly = true;
    } else {
      throw new GatewayError(`unknown enrol option "${arg}"`, { exitCode: 2 });
    }
  }
  return flags;
}

async function cmdEnrol(rest, deps) {
  const log = deps.log;
  const flags = parseEnrolFlags(rest);

  if (!INSTANCE_ID_RE.test(flags.instance ?? '')) {
    throw new GatewayError(
      `--instance must match ${INSTANCE_ID_RE.source} (got "${flags.instance ?? ''}")`,
      { exitCode: 2 }
    );
  }
  if (flags.originsOnly && flags.owner !== undefined) {
    throw new GatewayError(
      '--owner cannot be combined with --origins-only: the owner changes only through a full enrol',
      { exitCode: 2 }
    );
  }
  if (flags.originsOnly && flags.rotate) {
    // --rotate rewrites the local enrol-token line; --origins-only writes no
    // token anywhere, so the flag is a silent no-op there (RECHECK-1, WP-07
    // finding 3a) — refuse it instead of ignoring it.
    throw new GatewayError(
      '--rotate cannot be combined with --origins-only: there is no token to rotate (origins-only writes none)',
      { exitCode: 2 }
    );
  }
  let owner = null;
  if (!flags.originsOnly) {
    if (flags.owner === undefined || String(flags.owner).trim() === '') {
      throw new GatewayError(
        'enrol needs --owner <email>: the identity that sees this instance through the owner link (SPEC contract 4)',
        { exitCode: 2 }
      );
    }
    owner = String(flags.owner).trim().toLowerCase();
    if (!isLowercaseEmail(owner)) {
      throw new GatewayError(`--owner is not an email: ${flags.owner}`, { exitCode: 2 });
    }
  }
  const origins = [];
  for (const raw of flags.origins) {
    const normalized = normalizeOrigin(raw);
    if (normalized === null) {
      throw new GatewayError(`--origin "${raw}" is not usable: ${ORIGIN_RULE}`, { exitCode: 2 });
    }
    if (!origins.includes(normalized)) origins.push(normalized);
  }
  if (origins.length < 1) throw new GatewayError('enrol needs at least one --origin', { exitCode: 2 });
  if (origins.length > MAX_ORIGINS) {
    throw new GatewayError(`at most ${MAX_ORIGINS} --origin values`, { exitCode: 2 });
  }

  const secretsPath = secretsPathOf(deps);
  let secretsText = readIfExists(secretsPath) ?? '';

  // Local-delivery precheck, BEFORE any wrangler call: appendToSecretsEnv
  // silently skips a duplicate key, so without this check a re-enrol would
  // replace the index hash with a token this machine never receives.
  const token = randomBytes(32).toString('hex');
  if (!flags.originsOnly && !flags.out) {
    const existingToken = parseSecretsValue(secretsText, ENROL_SECRET_KEY);
    if (existingToken !== null && !flags.rotate) {
      throw new GatewayError(
        `PA_GATEWAY_ENROL_TOKEN already exists in ${secretsPath} — rerun with --rotate (or --out for another machine); nothing was written`,
        { exitCode: 2 }
      );
    }
  }

  const authEnv = enrolAuthEnv(deps, secretsText);
  const ns = resolveNamespaceId(deps);
  log(`[1/3] Reading the enrol index (namespace ${ns})`);

  const got = await deps.runWrangler(
    ['kv', 'key', 'get', 'instances', '--namespace-id', ns, '--remote', '--config', GATEWAY_CONFIG_NAME],
    { authEnv, useLiveConfig: false }
  );
  const gotOut = `${got.stdout}\n${got.stderr}`;
  const indexMissing = got.code !== 0 && NOT_FOUND_RE.test(gotOut);
  if (got.code !== 0 && !indexMissing) failFromToolOutput(gotOut);
  const previousIndex = indexMissing ? null : got.stdout;

  const newJson = flags.originsOnly
    ? setEnrolOrigins(previousIndex, flags.instance, origins)
    : upsertEnrolIndex(previousIndex, flags.instance, sha256Hex(token), new Date().toISOString(), origins, owner);
  log('[2/3] Writing the index');

  const put = await deps.runWrangler(
    ['kv', 'key', 'put', 'instances', newJson, '--namespace-id', ns, '--remote', '--config', GATEWAY_CONFIG_NAME],
    { authEnv, useLiveConfig: false }
  );
  if (put.code !== 0) failFromToolOutput(`${put.stdout}\n${put.stderr}`);

  if (!flags.originsOnly) {
    log('[3/3] Delivering the enrol token');
    if (flags.out) {
      // For another machine: the token leaves through a 0600 file, never the index.
      mkdirSync(dirname(flags.out), { recursive: true });
      writeFileSync(flags.out, `${ENROL_SECRET_KEY}=${token}\n`);
      try {
        chmodSync(flags.out, 0o600);
      } catch {
        // best-effort on filesystems without posix modes
      }
    } else if (flags.rotate) {
      // appendToSecretsEnv silently skips a duplicate key, so --rotate
      // rewrites the file: drop the old line, then append the new one.
      const withoutOld = secretsText
        .split('\n')
        .filter((line) => !line.startsWith(`${ENROL_SECRET_KEY}=`))
        .join('\n');
      secretsText = appendToSecretsEnv(withoutOld, ENROL_SECRET_KEY, token);
      writeFileSync(secretsPath, secretsText);
    } else {
      secretsText = appendToSecretsEnv(secretsText, ENROL_SECRET_KEY, token);
      writeFileSync(secretsPath, secretsText);
    }
    log(`token stored for this instance: ${maskSecret(token)}`);
  }

  if (flags.originsOnly) {
    log(`origins for ${flags.instance}: ${origins.join(',')}`);
  } else {
    log(`enrol done: ${flags.instance} owner=${owner} origins=${origins.join(',')} token=${maskSecret(token)}`);
  }
  return 0;
}

// --- unenrol (SPEC contract 3, DP-5(b); the index write is the revocation) --------

function parseUnenrolFlags(rest) {
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--instance') {
      const value = rest[++i];
      if (value === undefined) throw new GatewayError('--instance needs a value', { exitCode: 2 });
      flags.instance = value;
    } else {
      throw new GatewayError(`unknown unenrol option "${rest[i]}"`, { exitCode: 2 });
    }
  }
  return flags;
}

async function cmdUnenrol(rest, deps) {
  const flags = parseUnenrolFlags(rest);
  if (!INSTANCE_ID_RE.test(flags.instance ?? '')) {
    throw new GatewayError(
      `--instance must match ${INSTANCE_ID_RE.source} (got "${flags.instance ?? ''}")`,
      { exitCode: 2 }
    );
  }
  const secretsText = readIfExists(secretsPathOf(deps)) ?? '';
  const authEnv = enrolAuthEnv(deps, secretsText);
  const ns = resolveNamespaceId(deps);

  // (1) read the index
  deps.log(`[1/3] Reading the enrol index (namespace ${ns})`);
  const got = await deps.runWrangler(
    ['kv', 'key', 'get', 'instances', '--namespace-id', ns, '--remote', '--config', GATEWAY_CONFIG_NAME],
    { authEnv, useLiveConfig: false }
  );
  const gotOut = `${got.stdout}\n${got.stderr}`;
  const indexMissing = got.code !== 0 && NOT_FOUND_RE.test(gotOut);
  if (got.code !== 0 && !indexMissing) failFromToolOutput(gotOut);

  let removedJson = null;
  if (!indexMissing) {
    try {
      removedJson = removeFromEnrolIndex(got.stdout, flags.instance);
    } catch {
      // The id not being in the index AND a CORRUPT index document both land
      // here (removeFromEnrolIndex throws for unknown id, null and
      // unparseable JSON alike): the index is left untouched either way, the
      // stale descriptor is still deleted below, and the command exits 1 —
      // never a silent success. A persistently corrupt KV `instances`
      // document wedges unenrol until it is hand-repaired; the ops runbook
      // (WP-16) carries the recovery sentence (RECHECK-1, WP-07 finding 2).
      removedJson = null; // id not in the index (or the index itself is corrupt)
    }
  }

  // (2) the index write IS the revocation — it comes before anything else
  if (removedJson !== null) {
    deps.log('[2/3] Writing the index without the entry (this is the revocation)');
    const put = await deps.runWrangler(
      ['kv', 'key', 'put', 'instances', removedJson, '--namespace-id', ns, '--remote', '--config', GATEWAY_CONFIG_NAME],
      { authEnv, useLiveConfig: false }
    );
    if (put.code !== 0) failFromToolOutput(`${put.stdout}\n${put.stderr}`);
  }

  // (3) delete the stale descriptor; "not found" counts as success
  deps.log('[3/3] Deleting the stale descriptor');
  const del = await deps.runWrangler(
    ['kv', 'key', 'delete', `desc:${flags.instance}`, '--namespace-id', ns, '--remote', '--config', GATEWAY_CONFIG_NAME],
    { authEnv, useLiveConfig: false }
  );
  const delOut = `${del.stdout}\n${del.stderr}`;
  if (del.code !== 0 && !NOT_FOUND_RE.test(delOut)) failFromToolOutput(delOut);

  if (removedJson === null) {
    throw new GatewayError(
      `unenrol: "${flags.instance}" was not enrolled (index unchanged; any stale desc:${flags.instance} deleted)`,
      { exitCode: 1 }
    );
  }

  deps.log(`unenrol done: ${flags.instance} (enrol token revoked; removed from every directory)`);
  deps.log(
    'next: on that machine remove the gateway: block (or set publish: false) and restart voice-inbox; its sessions end only at expiry or a jwt-secret rotation there'
  );
  return 0;
}

// --- keys -------------------------------------------------------------------------

function cmdKeys(rest, deps) {
  if (rest.length > 0) {
    // keys takes no options; a stray argument is a typo (RECHECK-1, WP-07
    // finding 3c) — refuse it instead of silently ignoring it.
    throw new GatewayError(`unknown keys option "${rest[0]}"`, { exitCode: 2 });
  }
  deps.log('[1/1] Reading the public key halves');
  const raw = readIfExists(passPublicPathOf(deps));
  if (raw === null) {
    throw new GatewayError(`no gateway keys at ${passPublicPathOf(deps)} — run deploy first`, { exitCode: 1 });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GatewayError(`${passPublicPathOf(deps)} is corrupt — re-run deploy.`, { exitCode: 1 });
  }
  const keys = Array.isArray(parsed.keys) ? parsed.keys : [];
  const current = typeof parsed.current === 'string' ? parsed.current : null;
  const ordered = [...keys].sort((a, b) => {
    if (a.kid === current) return -1;
    if (b.kid === current) return 1;
    return 0;
  });
  deps.log('# voice_inbox.gateway.pass_keys (paste into ~/.pa/config.yaml, then restart voice-inbox)');
  for (const key of ordered) {
    deps.log(`- {kid: ${key.kid}, kty: ${key.kty}, crv: ${key.crv}, x: ${key.x}, y: ${key.y}}`);
  }
  return 0;
}

// --- rotate-key ---------------------------------------------------------------------

async function cmdRotateKey(rest, deps) {
  const log = deps.log;
  if (rest.length > 0) {
    throw new GatewayError(`unknown rotate-key option "${rest[0]}"`, { exitCode: 2 });
  }
  const liveText = readIfExists(liveConfigPathOf(deps));
  if (liveText === null) {
    throw new GatewayError(`no live config at relay/${GATEWAY_CONFIG_NAME} — run deploy first`, { exitCode: 1 });
  }
  const { authEnv, hasTokenPair } = await deployAuth(deps);
  log('[1/3] New signing key (held in memory only)');
  const generated = await generatePassKey();

  log('[2/3] Storing PASS_SIGNING_JWK on the Worker');
  await putSecret(deps, authEnv, 'PASS_SIGNING_JWK', generated.privateJwkText, hasTokenPair);

  log('[3/3] Rewriting PASS_KID and redeploying');
  const newLive = liveText.replace(/^PASS_KID[ \t]*=[^\r\n]*/m, `PASS_KID = "${generated.kid}"`);
  if (newLive === liveText) {
    throw new GatewayError(`relay/${GATEWAY_CONFIG_NAME} has no PASS_KID var — run deploy first`, { exitCode: 1 });
  }
  writeFileSync(liveConfigPathOf(deps), newLive);
  const deploy = await deps.runWrangler(['deploy', '--config', GATEWAY_CONFIG_NAME], {
    authEnv,
    useLiveConfig: false,
  });
  if (deploy.code !== 0) failFromToolOutput(`${deploy.stdout}\n${deploy.stderr}`, { hasTokenPair });

  // Persist-after-put: only now may the local key file learn the new key.
  const previous = readIfExists(passPublicPathOf(deps));
  let keys = [];
  if (previous !== null) {
    try {
      const parsed = JSON.parse(previous);
      if (Array.isArray(parsed.keys)) keys = parsed.keys.filter((k) => k && typeof k.kid === 'string');
    } catch {
      keys = [];
    }
  }
  keys = keys.filter((k) => k.kid !== generated.kid);
  keys.push(generated.publicJwk);
  while (keys.length > MAX_PASS_KEYS) keys.shift();
  writeJsonPrivate(passPublicPathOf(deps), { v: 1, current: generated.kid, keys });

  log('rotate-key done.');
  log(
    'update pass_keys on every home (gateway_setup.mjs keys) and restart voice-inbox; sign-ins through the gateway fail on a home until it has the new key.'
  );
  return 0;
}

// --- Entry --------------------------------------------------------------------------

export async function runSubcommand(argv, deps) {
  const log = deps.log;
  try {
    if (argv.includes('--help') || argv.includes('-h')) {
      log(USAGE);
      return 0;
    }
    const [cmd, ...rest] = argv;
    if (cmd === 'deploy') return await cmdDeploy(rest, deps);
    if (cmd === 'enrol') return await cmdEnrol(rest, deps);
    if (cmd === 'unenrol') return await cmdUnenrol(rest, deps);
    if (cmd === 'keys') return cmdKeys(rest, deps);
    if (cmd === 'rotate-key') return await cmdRotateKey(rest, deps);
    log(`unknown command: ${cmd ?? '(none)'}`);
    log(USAGE);
    return 2;
  } catch (err) {
    if (err instanceof GatewayError) {
      log(err.message);
      if (err.detail) {
        for (const line of String(err.detail).split('\n')) log(`    ${line}`);
      }
      return err.exitCode ?? 1;
    }
    log(`gateway: ${err && err.message ? err.message : err}`);
    return 1;
  }
}

function realDeps() {
  return {
    runWrangler,
    paHome: paHomeDir,
    relayDir: DEFAULT_RELAY_DIR,
    log: console.log,
    fetchFn: (url, opts) => globalThis.fetch(url, opts),
  };
}

// main() runs ONLY on direct entry — importing this module must not run any
// subcommand, read any state file, or reach for wrangler (same idiom and
// realpathSync guard as relay_setup.mjs).
function isMainEntry() {
  if (!process.argv[1]) return false;
  if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

export async function main(argv = process.argv.slice(2)) {
  return runSubcommand(argv, realDeps());
}

if (isMainEntry()) {
  main().then((code) => {
    process.exitCode = code ?? 0;
  });
}

// b64urlEncode is part of the pinned codec import surface for this script
// (SPEC contract 15): re-exported so the import is never a dead binding.
export { b64urlEncode };
