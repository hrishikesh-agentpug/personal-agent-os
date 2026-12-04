/**
 * relay-setup.test.mjs — pure unit tests for scripts/relay_setup.mjs
 * (edge-relay wave WP-R3). NO network, NO wrangler spawn, NO writes: every
 * case runs the exported pure seams over pinned fixture text, plus the REAL
 * tracked example files (wrangler.toml.example, relay.config.example.json) so
 * the tests consume real producer output, never hand-built stand-ins.
 *
 * Machine rule: this file is plain .mjs registered as a real node:test suite
 * (the dark-file detector fails a zero-test file) — see § Node tests in
 * ~/.claude/machine-notes.md and the repo's scoped-run convention
 * (`PA_BUILD_LOCK=0 npm test -- relay-setup.test.mjs`).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MSG_DUAL_ACCOUNT,
  MSG_HEALTHZ,
  MSG_NOT_LOGGED_IN,
  MSG_OFFLINE,
  MSG_SUBDOMAIN,
  MSG_TOKEN_BAD,
  MSG_TOKEN_PERMS,
  MSG_TOKEN_WRONG_ACCOUNT,
  appendToSecretsEnv,
  buildLiveConfig,
  buildRelayPollerLauncherVbs,
  classifyTokenAuth,
  humanizeWranglerError,
  maskSecret,
  parseDeployUrl,
  parseSecretsValue,
  parseTomlStringField,
  resolveWranglerAuth,
  subdomainMissing,
} from '../../scripts/relay_setup.mjs';

// The no-leaked-child-process check must observe the module RIGHT AFTER its
// first import, before the test runner arms anything of its own — evaluated
// at module scope, asserted inside a test below.
const resourcesAfterImport = process.getActiveResourcesInfo();

test('importing relay_setup.mjs spawns nothing and starts nothing', () => {
  assert.ok(!resourcesAfterImport.includes('ChildProcess'));
  assert.ok(!resourcesAfterImport.includes('TCPSocketWrap'));
  assert.ok(!resourcesAfterImport.includes('Timeout'));
});

// --- buildLiveConfig (real tracked example = real producer output) ----------

test('buildLiveConfig fills name + bucket and leaves every other line byte-identical', () => {
  const exampleText = readFileSync(new URL('../wrangler.toml.example', import.meta.url), 'utf8');
  const out = buildLiveConfig(exampleText, { name: 'my-relay', bucketName: 'my-relay-relay-bucket' });
  const inLines = exampleText.split('\n');
  const outLines = out.split('\n');
  assert.equal(outLines.length, inLines.length, 'line count must not change');
  let changed = 0;
  for (let i = 0; i < inLines.length; i++) {
    if (inLines[i] === outLines[i]) continue;
    changed += 1;
    assert.ok(
      /^name[ \t]*=/.test(inLines[i]) || /^bucket_name[ \t]*=/.test(inLines[i]),
      `unexpected line changed: ${JSON.stringify(inLines[i])}`
    );
  }
  assert.equal(changed, 2);
  assert.ok(outLines.includes('name = "my-relay"'));
  assert.ok(outLines.includes('bucket_name = "my-relay-relay-bucket"'));
});

test('buildLiveConfig preserves CRLF on the replaced lines', () => {
  const crlf = 'name = "old"\r\nmain = "worker.js"\r\nbucket_name = "old-b"\r\n';
  const out = buildLiveConfig(crlf, { name: 'new', bucketName: 'new-b' });
  assert.equal(out, 'name = "new"\r\nmain = "worker.js"\r\nbucket_name = "new-b"\r\n');
});

test('buildLiveConfig rejects a template missing the name/bucket lines', () => {
  assert.throws(() => buildLiveConfig('main = "worker.js"\n', { name: 'x', bucketName: 'y' }), /unusable/);
});

// --- parseDeployUrl -----------------------------------------------------------

test('parseDeployUrl extracts the URL from a realistic deploy stdout', () => {
  const stdout = [
    'Uploaded voice-inbox-relay (2.31 sec)',
    'Deployed voice-inbox-relay triggers (0.62 sec) — currently viewed version',
    '  https://voice-inbox-relay.example-subdomain.workers.dev',
    'Current Version ID: 9f4e0c1a-1111-2222-3333-444444444444',
  ].join('\n');
  assert.equal(
    parseDeployUrl(stdout),
    'https://voice-inbox-relay.example-subdomain.workers.dev'
  );
});

test('parseDeployUrl returns null on a no-URL sample', () => {
  assert.equal(parseDeployUrl('Total Upload: 12 KiB\nnothing here'), null);
  assert.equal(parseDeployUrl(''), null);
  assert.equal(parseDeployUrl(null), null);
});

// --- subdomainMissing ----------------------------------------------------------

test('subdomainMissing detects the pinned subdomain row', () => {
  assert.equal(
    subdomainMissing('✘ [ERROR] A workers.dev subdomain is not configured for this account.'),
    true
  );
  assert.equal(
    subdomainMissing('✘ [ERROR] Something else failed entirely.'),
    false
  );
  assert.equal(subdomainMissing(''), false);
  assert.equal(subdomainMissing(null), false);
});

// --- buildRelayPollerLauncherVbs (2026-09-10 launch-cadence wave, WP-B) ------

const SAMPLE_PKG_DIR = 'C:\\repo\\projects\\voice-inbox';
const SAMPLE_PS1_PATH = 'C:\\repo\\projects\\voice-inbox\\scripts\\relay_start.ps1';
const SAMPLE_LOCK_PATH = 'C:\\Users\\example\\.pa\\voice-inbox\\relay-poller.lock';

test('buildRelayPollerLauncherVbs sets shell.CurrentDirectory before any shell.Run', () => {
  const text = buildRelayPollerLauncherVbs(SAMPLE_PKG_DIR, SAMPLE_PS1_PATH, SAMPLE_LOCK_PATH);
  const cwdIdx = text.indexOf('shell.CurrentDirectory');
  const runIdx = text.indexOf('shell.Run');
  assert.ok(cwdIdx >= 0, 'CurrentDirectory assignment not found');
  assert.ok(runIdx >= 0, 'shell.Run not found');
  assert.ok(cwdIdx < runIdx, 'CurrentDirectory must be set before any shell.Run');
});

test('buildRelayPollerLauncherVbs guards with WScript.Quit 0 before the powershell.exe launch', () => {
  const text = buildRelayPollerLauncherVbs(SAMPLE_PKG_DIR, SAMPLE_PS1_PATH, SAMPLE_LOCK_PATH);
  const quitIdx = text.indexOf('WScript.Quit 0');
  const runIdx = text.indexOf('shell.Run "powershell.exe');
  assert.ok(quitIdx >= 0, 'guard line not found');
  assert.ok(runIdx >= 0, 'powershell.exe launch line not found');
  assert.ok(quitIdx < runIdx, 'the guard must run before spawning powershell.exe');
});

test('buildRelayPollerLauncherVbs bakes the lock path passed in', () => {
  const text = buildRelayPollerLauncherVbs(SAMPLE_PKG_DIR, SAMPLE_PS1_PATH, SAMPLE_LOCK_PATH);
  assert.ok(text.includes(`lockPath = "${SAMPLE_LOCK_PATH}"`));
});

test('buildRelayPollerLauncherVbs carries ReadJsonPid and the double-filtered PidIsLiveNode', () => {
  const text = buildRelayPollerLauncherVbs(SAMPLE_PKG_DIR, SAMPLE_PS1_PATH, SAMPLE_LOCK_PATH);
  assert.ok(text.includes('Function ReadJsonPid(path)'));
  assert.ok(text.includes('Function PidIsLiveNode(pid)'));
  assert.ok(text.includes('/FI ""PID eq'));
  assert.ok(text.includes('/FI ""IMAGENAME eq node.exe""'));
  assert.ok(text.includes('| find /I ""node.exe""'));
  // This file's variable is `shell`, not `WshShell` — the only permitted rename.
  assert.ok(text.includes('shell.Run(cmdText, 0, True)'));
});

test('buildRelayPollerLauncherVbs is CRLF-joined', () => {
  const text = buildRelayPollerLauncherVbs(SAMPLE_PKG_DIR, SAMPLE_PS1_PATH, SAMPLE_LOCK_PATH);
  assert.ok(text.includes('\r\n'));
  assert.ok(!/[^\r]\n/.test(text), 'every line break must be CRLF, not a bare LF');
});

// --- humanizeWranglerError: each detection row → its message row ---------------

test('humanizeWranglerError maps each failure-table detection row to its pinned message', () => {
  // offline row
  assert.equal(
    humanizeWranglerError('getaddrinfo ENOTFOUND api.cloudflare.com'),
    MSG_OFFLINE
  );
  assert.equal(
    humanizeWranglerError('connect ECONNREFUSED 127.0.0.1:443'),
    MSG_OFFLINE
  );
  // subdomain row
  assert.equal(
    humanizeWranglerError('✘ [ERROR] A workers.dev subdomain is not configured for this account.'),
    MSG_SUBDOMAIN
  );
  // name-taken row
  assert.equal(
    humanizeWranglerError(
      '✘ [ERROR] The worker name "voice-inbox-relay" is already assigned to a different worker.',
      { workerName: 'voice-inbox-relay' }
    ),
    'The worker name "voice-inbox-relay" is taken on your account. Re-run with: node scripts/relay_setup.mjs --name voice-inbox-relay-2'
  );
  // whoami row (generic) vs dual-account row (no CF_RELAY_* pair)
  const notAuthText = '✘ [ERROR] You are not authenticated. Run `wrangler login` to authenticate.';
  assert.equal(humanizeWranglerError(notAuthText), MSG_DUAL_ACCOUNT);
  assert.equal(humanizeWranglerError(notAuthText, { hasTokenPair: true }), MSG_NOT_LOGGED_IN);
  // healthz row is a step-10 condition, not tool text — assert its pinned constant
  assert.equal(
    MSG_HEALTHZ,
    'The relay deployed but is not answering yet (free-tier deploys can lag ~30 s). ' +
      'Wait a minute and re-run — everything else is already done.'
  );
});

test('humanizeWranglerError maps the 403 row to the missing-permissions message in token mode', () => {
  assert.equal(
    humanizeWranglerError('✘ [ERROR] A request to the Cloudflare API failed with status 403', {
      hasTokenPair: true,
    }),
    MSG_TOKEN_PERMS
  );
  assert.notEqual(
    humanizeWranglerError('✘ [ERROR] A request to the Cloudflare API failed with status 403'),
    MSG_TOKEN_PERMS
  );
});

// --- the three pinned token-mode messages (step 2) -----------------------------

test('classifyTokenAuth pins the three token-mode failure messages', () => {
  // machine-proof shape: bogus token → /user/tokens/verify + codes 6003/6111
  const bogusProofText =
    'Fetching credentials...\n' +
    '- /user/tokens/verify\n' +
    '✘ [ERROR] Invalid request headers [code: 6003]\n' +
    'Invalid format for Authorization header [code: 6111]';
  assert.equal(classifyTokenAuth(bogusProofText, 'acct123'), MSG_TOKEN_BAD);
  // authenticated but wrong account (account id absent from output)
  assert.equal(
    classifyTokenAuth('👋 You are logged in with an API Token\n│ Other Account │ ffff0000ffff0000 │', 'acct123'),
    MSG_TOKEN_WRONG_ACCOUNT
  );
  // authenticated AND relay account id present → ok (null)
  assert.equal(
    classifyTokenAuth('👋 You are logged in with an API Token\n│ Relay Acct │ acct123 │', 'acct123'),
    null
  );
  // spawn-level network failure surfaces the offline row
  assert.equal(classifyTokenAuth('spawn npx ENOENT', 'acct123'), MSG_OFFLINE);
  assert.equal(MSG_TOKEN_BAD, 'The relay API token did not authenticate. Check CF_RELAY_API_TOKEN in ' +
    '~/.pa/secrets.env, or re-create it in the Cloudflare dashboard.');
  assert.equal(MSG_TOKEN_WRONG_ACCOUNT, "That API token belongs to a different Cloudflare account. Point CF_RELAY_ACCOUNT_ID at " +
    "the token's account, or create the token on the relay account.");
  assert.equal(MSG_TOKEN_PERMS, 'The relay API token is missing permissions. It needs exactly: Workers Scripts Edit, ' +
    'Workers R2 Storage Edit, Account Settings Read.');
});

// --- appendToSecretsEnv / parseSecretsValue ------------------------------------

test('appendToSecretsEnv appends once and is idempotent on re-run', () => {
  assert.equal(appendToSecretsEnv('', 'VOICE_INBOX_RELAY_SECRET', 'abc'), 'VOICE_INBOX_RELAY_SECRET=abc\n');
  assert.equal(
    appendToSecretsEnv('OTHER=1\n', 'VOICE_INBOX_RELAY_SECRET', 'abc'),
    'OTHER=1\nVOICE_INBOX_RELAY_SECRET=abc\n'
  );
  // no trailing newline in the existing file → one is added, key appended once
  assert.equal(
    appendToSecretsEnv('OTHER=1', 'VOICE_INBOX_RELAY_SECRET', 'abc'),
    'OTHER=1\nVOICE_INBOX_RELAY_SECRET=abc\n'
  );
  // idempotent: key already present → text unchanged, value never rotated
  const once = appendToSecretsEnv('OTHER=1\n', 'K2', 'v2');
  assert.equal(appendToSecretsEnv(once, 'K2', 'DIFFERENT'), once);
  // a commented-out line does not count as present
  assert.equal(appendToSecretsEnv('# K2=commented\n', 'K2', 'v'), '# K2=commented\nK2=v\n');
});

test('parseSecretsValue reads KEY=value lines and skips comments', () => {
  assert.equal(parseSecretsValue('# c\nVOICE_INBOX_RELAY_SECRET=abc\n', 'VOICE_INBOX_RELAY_SECRET'), 'abc');
  assert.equal(parseSecretsValue('K="quoted"', 'K'), 'quoted');
  assert.equal(parseSecretsValue("K='sq'", 'K'), 'sq');
  assert.equal(parseSecretsValue('K=  spaced  \n', 'K'), 'spaced');
  assert.equal(parseSecretsValue('# K=commented\n', 'K'), null);
  assert.equal(parseSecretsValue('', 'K'), null);
});

// --- resolveWranglerAuth (four cases + masking) --------------------------------

test('resolveWranglerAuth returns the token env object when BOTH keys are present (env wins)', () => {
  const token = 'tok-secret-abcd1234';
  const account = 'a1b2c3d4deadbeef00';
  const fromEnv = resolveWranglerAuth({
    env: { CF_RELAY_API_TOKEN: token, CF_RELAY_ACCOUNT_ID: account },
    secretsEnvText: `CF_RELAY_API_TOKEN=fromfile\nCF_RELAY_ACCOUNT_ID=acct2\n`,
  });
  assert.equal(fromEnv.mode, 'token');
  assert.equal(fromEnv.authEnv.CLOUDFLARE_API_TOKEN, token);
  assert.equal(fromEnv.authEnv.CLOUDFLARE_ACCOUNT_ID, account);
  assert.equal(fromEnv.tokenSource, 'environment');

  const fromFile = resolveWranglerAuth({
    env: {},
    secretsEnvText: `CF_RELAY_API_TOKEN=${token}\nCF_RELAY_ACCOUNT_ID=${account}\n`,
  });
  assert.equal(fromFile.mode, 'token');
  assert.equal(fromFile.authEnv.CLOUDFLARE_API_TOKEN, token);
  assert.equal(fromFile.authEnv.CLOUDFLARE_ACCOUNT_ID, account);
});

test('resolveWranglerAuth: neither key → login mode', () => {
  const auth = resolveWranglerAuth({ env: {}, secretsEnvText: '' });
  assert.equal(auth.mode, 'login');
  assert.equal(auth.halfSet, false);
});

test('resolveWranglerAuth: a half-set pair falls back to login mode and never silently deploys', () => {
  const token = 'tok-secret-abcd1234';
  const onlyToken = resolveWranglerAuth({ env: { CF_RELAY_API_TOKEN: token }, secretsEnvText: '' });
  assert.equal(onlyToken.mode, 'login');
  assert.equal(onlyToken.halfSet, true);
  assert.deepEqual(onlyToken.missing, ['CF_RELAY_ACCOUNT_ID']);

  const onlyAccount = resolveWranglerAuth({ env: { CF_RELAY_ACCOUNT_ID: 'acct' }, secretsEnvText: '' });
  assert.equal(onlyAccount.mode, 'login');
  assert.equal(onlyAccount.halfSet, true);
  assert.deepEqual(onlyAccount.missing, ['CF_RELAY_API_TOKEN']);
});

test('resolveWranglerAuth: no return value or log line ever contains the token value outside authEnv', () => {
  // NOTE (spec contradiction, reported to the orchestrator): the spec requires
  // BOTH "returns the token env object" AND "no return value contains the
  // token value" — mutually exclusive when runWrangler needs the raw token.
  // Resolution: the raw token rides ONLY authEnv.CLOUDFLARE_API_TOKEN; every
  // other field, every display string, and login-mode returns never carry it,
  // and all printed output uses maskSecret.
  const token = 'tok-secret-abcd1234';
  const account = 'a1b2c3d4deadbeef00';
  const fromFile = resolveWranglerAuth({
    env: {},
    secretsEnvText: `CF_RELAY_API_TOKEN=${token}\nCF_RELAY_ACCOUNT_ID=${account}\n`,
  });
  const serialized = JSON.stringify(fromFile).replace(`"CLOUDFLARE_API_TOKEN":"${token}"`, '""');
  assert.ok(!serialized.includes(token), 'token must appear only inside authEnv.CLOUDFLARE_API_TOKEN');
  // login-mode returns (incl. half-set) never carry any input value at all
  assert.ok(!JSON.stringify(resolveWranglerAuth({ env: { CF_RELAY_API_TOKEN: token }, secretsEnvText: '' })).includes(token));
  assert.ok(!JSON.stringify(resolveWranglerAuth({ env: {}, secretsEnvText: `CF_RELAY_API_TOKEN=${token}\n` })).includes(token));
  // displayed form masks the token to its last 4 chars
  assert.equal(fromFile.maskedToken, '…' + token.slice(-4));
  assert.ok(!fromFile.maskedToken.includes(token));
  assert.equal(maskSecret(token), '…1234');
});

// --- parseTomlStringField ------------------------------------------------------

test('parseTomlStringField reads the live-config fields', () => {
  assert.equal(parseTomlStringField('name = "a"\nbucket_name = "b"', 'name'), 'a');
  assert.equal(parseTomlStringField('name = "MAILBOX"\nclass_name = "X"', 'class_name'), 'X');
  assert.equal(parseTomlStringField('nope', 'name'), null);
  assert.equal(parseTomlStringField('name = "x"\r\n', 'name'), 'x');
});

// ---------------------------------------------------------------------------
// Provisioning for another machine (cloud-gateway wave WP-10, SPEC contract
// 9.4). The new seams are imported dynamically so the red-first record stays
// scoped to the new suites (a static import of a missing export is a module
// link error that fails every pre-existing test too).
// ---------------------------------------------------------------------------

const {
  assertProvisionTarget,
  buildProvisionBundle,
  buildProvisionLiveConfig,
  parseArgs,
  provisionLiveConfigPath,
} = await import(new URL('../../scripts/relay_setup.mjs', import.meta.url).href);

const setupSource = readFileSync(new URL('../../scripts/relay_setup.mjs', import.meta.url), 'utf8');

// Slices one top-level function's source: from its header to the next
// column-0 declaration (the body is indented, so column-0 hits are safe).
function sliceFunctionSource(header) {
  const at = setupSource.indexOf(header);
  assert.ok(at >= 0, `${header} found in relay_setup.mjs`);
  const rest = setupSource.slice(at);
  const next = rest.slice(1).search(/\n(async function |function |const |let |class |export )/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

const REAL_EXAMPLE = JSON.parse(
  readFileSync(new URL('../relay.config.example.json', import.meta.url), 'utf8')
);

test('parseArgs: --provision-only requires --name (exit 2)', () => {
  assert.throws(
    () => parseArgs(['--provision-only']),
    (e) => e.exitCode === 2 && /--name/.test(e.message)
  );
});

test('parseArgs: --provision-only requires --home-port (exit 2)', () => {
  assert.throws(
    () => parseArgs(['--provision-only', '--name', 'pa-work-relay']),
    (e) => e.exitCode === 2 && /--home-port/.test(e.message)
  );
});

test('parseArgs: --home-port is accepted only as an integer 1..65535 (exit 2 otherwise)', () => {
  assert.throws(
    () => parseArgs(['--provision-only', '--name', 'x', '--home-port', '0']),
    (e) => e.exitCode === 2
  );
  assert.throws(
    () => parseArgs(['--provision-only', '--name', 'x', '--home-port', '70000']),
    (e) => e.exitCode === 2
  );
  assert.throws(
    () => parseArgs(['--provision-only', '--name', 'x', '--home-port', 'abc']),
    (e) => e.exitCode === 2
  );
});

test('parseArgs: the full provisioning flag set parses', () => {
  const args = parseArgs(['--provision-only', '--name', 'pa-work-relay', '--home-port', '8788']);
  assert.equal(args.provisionOnly, true);
  assert.equal(args.name, 'pa-work-relay');
  assert.equal(args.homePort, 8788);
  const plain = parseArgs([]);
  assert.equal(plain.provisionOnly, false, 'no --provision-only: the default setup path');
  assert.equal(plain.name, 'voice-inbox-relay');
});

test('provisionLiveConfigPath is the per-worker wrangler.<name>.toml beside the template', () => {
  const p = provisionLiveConfigPath('D:/repo/relay', 'pa-work-relay');
  assert.ok(
    p.endsWith('wrangler.pa-work-relay.toml'),
    `per-worker config name: ${p}`
  );
  assert.ok(
    p.includes('relay'),
    `the config lives beside the template (in the relay dir): ${p}`
  );
});

test(`assertProvisionTarget refuses this machine's own relay by literal and by parsed live-config name`, () => {
  assert.throws(
    () => assertProvisionTarget('voice-inbox-relay', '', ''),
    (e) =>
      e.exitCode === 2 &&
      e.message === `refusing to provision "voice-inbox-relay": it is this machine's own relay`
  );
  assert.throws(
    () => assertProvisionTarget('my-relay', 'name = "my-relay"\nbucket_name = "b"\n', ''),
    (e) =>
      e.exitCode === 2 &&
      e.message === `refusing to provision "my-relay": it is this machine's own relay`
  );
});

test('assertProvisionTarget refuses the gateway by literal, by pa-gateway, and by the parsed gateway config name', () => {
  for (const name of ['gateway', 'pa-gateway']) {
    assert.throws(
      () => assertProvisionTarget(name, '', ''),
      (e) => e.exitCode === 2 && e.message === `refusing to provision "${name}": it is the gateway`
    );
  }
  assert.throws(
    () => assertProvisionTarget('the-gateway-name', '', 'name = "the-gateway-name"\n'),
    (e) => e.exitCode === 2 && e.message === 'refusing to provision "the-gateway-name": it is the gateway'
  );
  // a name that merely differs from the gateway's parsed name is not refused here
  assert.doesNotThrow(() => assertProvisionTarget('whatever', '', 'name = "the-gateway-name"\n'));
});

test('assertProvisionTarget accepts a normal second-relay name', () => {
  assert.doesNotThrow(() =>
    assertProvisionTarget('pa-work-relay', 'name = "voice-inbox-relay"\n', 'name = "pa-gateway"\n')
  );
});

test('buildProvisionBundle produces the exact contract 9.4 relay.json and secret fragment', () => {
  const { relayJson, fragment } = buildProvisionBundle({
    stableUrl: 'https://pa-work-relay.example-subdomain.workers.dev',
    homePort: 8788,
    secret: 'hexsecret',
    example: REAL_EXAMPLE,
  });
  assert.deepEqual(relayJson, {
    worker_base_url: 'https://pa-work-relay.example-subdomain.workers.dev',
    home_base_url: 'http://127.0.0.1:8788',
    poll_wait_ms: 25000,
    request_deadline_ms: 55000,
    localhost_timeout_ms: 50000,
    nudge_poll_ms: 3000,
    publish_debounce_ms: 1500,
    lanes: 1,
    claim_mode: 'short',
    short_poll_interval_ms: 5000,
  });
  assert.equal(fragment, 'VOICE_INBOX_RELAY_SECRET=hexsecret\n');
});

test('buildProvisionLiveConfig appends exactly one v1 Mailbox migration to the real example; buildLiveConfig has none', () => {
  const exampleText = readFileSync(new URL('../wrangler.toml.example', import.meta.url), 'utf8');
  const provisioned = buildProvisionLiveConfig(exampleText, {
    name: 'pa-work-relay',
    bucketName: 'pa-work-relay-relay-bucket',
  });
  // Count only non-comment block headers: the template's own COMMENT mentions
  // "[[migrations]] must not be added", so a raw substring count over the
  // whole text reads 2.
  const blockCount = (text) => (text.match(/^\[\[migrations\]\]/gm) ?? []).length;
  assert.equal(
    blockCount(provisioned),
    1,
    'exactly one [[migrations]] block'
  );
  assert.ok(provisioned.includes('tag = "v1"'));
  assert.ok(provisioned.includes('new_sqlite_classes = ["Mailbox"]'));
  assert.equal(
    provisioned.endsWith('\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["Mailbox"]\n'),
    true,
    'the migration block is the appended tail'
  );
  assert.equal(
    blockCount(exampleText),
    0,
    'the tracked template itself carries no migration block (C-14: it was lost in 16d043a)'
  );
  // The template's "NO wrangler migration needed" comment is FALSE for a
  // provisioned config: an operator following it would delete the required
  // block. buildProvisionLiveConfig replaces it with the corrective sentence
  // in the provisioned output only — the template keeps its own comment.
  assert.equal(
    /must not be added/.test(provisioned),
    false,
    'the stale no-migration comment must not survive into the provisioned config'
  );
  assert.ok(
    provisioned.includes('A fresh deployment REQUIRES the [[migrations]] block'),
    'the provisioned config carries the corrective comment instead'
  );
  assert.ok(
    /must not be added/.test(exampleText),
    'the tracked template itself is untouched (its comment still reads as before)'
  );
  const plain = buildLiveConfig(exampleText, { name: 'n', bucketName: 'b' });
  assert.equal(blockCount(plain), 0, 'the normal setup path still has no migration block');
  assert.equal(
    /must not be added/.test(plain),
    true,
    'the normal setup path (existing namespace) keeps the template comment unchanged'
  );
});

test('structural pin: runProvision never writes the state-root relay.json and never touches schtasks', () => {
  const src = sliceFunctionSource('async function runProvision(');
  assert.ok(!/schtasks/.test(src), 'runProvision must not register a scheduled task');
  assert.ok(
    !/join\(\s*stateDir\s*,\s*'relay\.json'\s*\)/.test(src),
    'runProvision must never target the state-root relay.json'
  );
  const calls = [...src.matchAll(/writeFileSync\(([^;]*);/g)].map((m) => m[1]);
  assert.ok(calls.length > 0, 'writeFileSync calls found in runProvision');
  for (const call of calls) {
    assert.ok(
      !/'relay\.json'/.test(call),
      `no write names the bare relay.json literal (the bundle write goes through its own path variable): ${call}`
    );
  }
  assert.ok(/relay-provision/.test(src), 'the bundle lands under relay-provision/');
  assert.ok(!/parseSecretsValue/.test(src), 'provisioning always generates a NEW secret, never reuses the local one');
});

// ---------------------------------------------------------------------------
// runSetup steps 1→5 with a stubbed wrangler runner (fix15, 2026-11-28).
// The Windows overnight flip died after step 4 with `ReferenceError:
// secretsText is not defined` — runSetup read identifiers that only exist
// inside authenticateCloudflare. Red-first contract over a temp PA_HOME and a
// temp relay dir holding the REAL tracked example:
//   (a) secrets.env WITH a relay secret → reused, file byte-identical;
//   (b) WITHOUT one → exactly one new VOICE_INBOX_RELAY_SECRET line appended.
// Both drive the runSetup deps seam ({ runWrangler, paHome, relayDir } — the
// narrowest seam, mirroring gateway_setup.mjs runSubcommand's injected deps).
// The stub answers whoami as a verified token auth and the bucket create with
// "already exists", then throws the STOP sentinel at `deploy` (step 6):
// reaching deploy proves steps 1-5 all ran, and no case ever touches the
// network or the repo's own relay/ directory.
// ---------------------------------------------------------------------------

const { runSetup } = await import(new URL('../../scripts/relay_setup.mjs', import.meta.url).href);

const RELAY_EXAMPLE_TEXT = readFileSync(new URL('../wrangler.toml.example', import.meta.url), 'utf8');
const RELAY_SECRET_KEY_LITERAL = 'VOICE_INBOX_RELAY_SECRET';
const FAKE_TOKEN = 'cf-fake-token-fix15';
const FAKE_ACCOUNT = 'fix15fakeacct00';

/** Runs fn with CF_RELAY_* scrubbed from process.env (env beats secrets.env). */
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

/** One fresh temp world: PA_HOME (config.yaml + secrets.env) + a relay dir. */
function makeRelayWorld({ withSecrets = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'relay-setup-home-'));
  const relayDir = mkdtempSync(join(tmpdir(), 'relay-setup-relay-'));
  writeFileSync(join(relayDir, 'wrangler.toml.example'), RELAY_EXAMPLE_TEXT);
  writeFileSync(join(home, 'config.yaml'), 'voice_inbox:\n  inbox_topic: "0_0"\n');
  let secrets = '';
  for (const [k, v] of Object.entries(withSecrets)) secrets = appendToSecretsEnv(secrets, k, v);
  if (secrets) writeFileSync(join(home, 'secrets.env'), secrets);
  return { home, relayDir, secretsPath: join(home, 'secrets.env') };
}

const STOP_AT_DEPLOY = new Error('fix15: sentinel — steps 1-5 are proven, stop before deploy');

/** Recording runWrangler stub: whoami = verified token auth, bucket = already exists. */
function makeWranglerStub() {
  const calls = [];
  const stub = async (args, opts = {}) => {
    calls.push({ args: [...args], opts: { ...opts } });
    if (args[0] === 'whoami') {
      return {
        code: 0,
        stdout: `👋 You are logged in with an API Token\n│ Relay Acct │ ${FAKE_ACCOUNT} │`,
        stderr: '',
      };
    }
    if (args[0] === 'r2') {
      return { code: 1, stdout: '', stderr: '✘ [ERROR] An R2 bucket with this name already exists' };
    }
    if (args[0] === 'deploy') throw STOP_AT_DEPLOY;
    return { code: 0, stdout: '', stderr: '' };
  };
  return { stub, calls };
}

/** Drives runSetup over the world with the stub; asserts it reached step 6. */
async function runSetupThroughStep5(world) {
  const { stub, calls } = makeWranglerStub();
  await assert.rejects(
    runSetup(parseArgs([]), {
      runWrangler: stub,
      paHome: () => world.home,
      relayDir: world.relayDir,
    }),
    (err) => err === STOP_AT_DEPLOY,
    'runSetup must reach the deploy step (step 6) — steps 1-5 all ran'
  );
  return calls;
}

test('runSetup step 5 reuses an existing relay secret and leaves secrets.env byte-identical', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeRelayWorld({
      withSecrets: {
        CF_RELAY_API_TOKEN: FAKE_TOKEN,
        CF_RELAY_ACCOUNT_ID: FAKE_ACCOUNT,
        [RELAY_SECRET_KEY_LITERAL]: 'existing-secret-never-rotate',
      },
    });
    try {
      const before = readFileSync(world.secretsPath, 'utf8');
      const calls = await runSetupThroughStep5(world);
      const after = readFileSync(world.secretsPath, 'utf8');
      assert.equal(after, before, 'secrets.env byte-identical — reuse, never rotate');
      assert.equal(
        parseSecretsValue(after, RELAY_SECRET_KEY_LITERAL),
        'existing-secret-never-rotate',
        'the pre-existing relay secret survives untouched'
      );
      assert.deepEqual(
        calls.map((c) => c.args[0]),
        ['whoami', 'r2', 'deploy'],
        'exact stubbed call sequence: auth whoami, bucket create, then the deploy sentinel'
      );
      assert.ok(
        existsSync(join(world.relayDir, 'wrangler.toml')),
        'the live config was written into the INJECTED relay dir'
      );
    } finally {
      rmSync(world.home, { recursive: true, force: true });
      rmSync(world.relayDir, { recursive: true, force: true });
    }
  });
});

test('runSetup step 5 with no relay secret appends EXACTLY one VOICE_INBOX_RELAY_SECRET line', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeRelayWorld({
      withSecrets: { CF_RELAY_API_TOKEN: FAKE_TOKEN, CF_RELAY_ACCOUNT_ID: FAKE_ACCOUNT },
    });
    try {
      const before = readFileSync(world.secretsPath, 'utf8');
      const calls = await runSetupThroughStep5(world);
      const after = readFileSync(world.secretsPath, 'utf8');
      assert.ok(after.startsWith(before), 'the original secrets.env text is preserved as the prefix');
      assert.equal(
        after.split('\n').filter((l) => l.startsWith(`${RELAY_SECRET_KEY_LITERAL}=`)).length,
        1,
        'exactly one new relay-secret line'
      );
      const generated = parseSecretsValue(after, RELAY_SECRET_KEY_LITERAL);
      assert.match(generated, /^[0-9a-f]{64}$/, 'a freshly generated 32-byte hex secret');
      assert.deepEqual(
        calls.map((c) => c.args[0]),
        ['whoami', 'r2', 'deploy'],
        'exact stubbed call sequence: auth whoami, bucket create, then the deploy sentinel'
      );
    } finally {
      rmSync(world.home, { recursive: true, force: true });
      rmSync(world.relayDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Code-only update mode (AI-609 WP-C): `--update-code --name <worker>`.
// Every case uses a stubbed runWrangler and an injected probeHealthz — no real
// wrangler, no network. New exports are reached through `setupMod` so a
// missing export fails only its own tests.
// ---------------------------------------------------------------------------

const setupMod = await import(new URL('../../scripts/relay_setup.mjs', import.meta.url).href);
const { readdirSync } = await import('node:fs');

const UPD_EXAMPLE = RELAY_EXAMPLE_TEXT;
const liveFor = (name) => buildLiveConfig(UPD_EXAMPLE, { name, bucketName: `${name}-relay-bucket` });

/** relative path -> bytes for every file under each root (recursive). */
function snapshotTree(roots) {
  const out = new Map();
  const walk = (root, dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(root, full);
      else out.set(`${root}::${full.slice(root.length)}`, readFileSync(full).toString('base64'));
    }
  };
  for (const root of roots) walk(root, root);
  return out;
}

/** A temp world with a live config + relay.json + secrets holding the CF pair and relay secret. */
function makeUpdateWorld({ local = null, provisioned = {}, gateway = null } = {}) {
  const world = makeRelayWorld({
    withSecrets: {
      CF_RELAY_API_TOKEN: FAKE_TOKEN,
      CF_RELAY_ACCOUNT_ID: FAKE_ACCOUNT,
      [RELAY_SECRET_KEY_LITERAL]: 'a'.repeat(64),
    },
  });
  if (local !== null) writeFileSync(join(world.relayDir, 'wrangler.toml'), local);
  for (const [name, text] of Object.entries(provisioned)) {
    writeFileSync(join(world.relayDir, `wrangler.${name}.toml`), text);
  }
  if (gateway !== null) writeFileSync(join(world.relayDir, 'wrangler.gateway.toml'), gateway);
  mkdirSync(join(world.home, 'voice-inbox'), { recursive: true });
  writeFileSync(
    join(world.home, 'voice-inbox', 'relay.json'),
    JSON.stringify({ claim_mode: 'long-poll', lanes: 3 })
  );
  return world;
}

function makeUpdateStub({ deployResult } = {}) {
  const calls = [];
  const stub = async (args, opts = {}) => {
    calls.push({ args: [...args], opts: { ...opts } });
    if (args[0] === 'whoami') {
      return { code: 0, stdout: `logged in with an API Token\n│ Relay Acct │ ${FAKE_ACCOUNT} │`, stderr: '' };
    }
    if (args[0] === 'deploy') {
      return (
        deployResult ?? {
          code: 0,
          stdout: 'Uploaded relay-a (1.0 sec)\nDeployed relay-a triggers\n  https://relay-a.example-sub.workers.dev\n',
          stderr: '',
        }
      );
    }
    throw new Error(`update-code: unexpected wrangler call ${JSON.stringify(args)}`);
  };
  return { stub, calls };
}

function cleanupWorld(world) {
  rmSync(world.home, { recursive: true, force: true });
  rmSync(world.relayDir, { recursive: true, force: true });
}

function updateDeps(world, stub, extra = {}) {
  return {
    runWrangler: stub,
    paHome: () => world.home,
    relayDir: world.relayDir,
    probeHealthz: async () => true,
    healthzTimeoutMs: 0,
    ...extra,
  };
}

function exitAndMessage(message, exitCode) {
  return (err) => err.exitCode === exitCode && err.message === message;
}

test('update-code: parseArgs accepts --update-code with an explicit --name', () => {
  const args = parseArgs(['--update-code', '--name', 'relay-a']);
  assert.equal(args.updateCode, true);
  assert.equal(args.name, 'relay-a');
  assert.equal(args.provisionOnly, false);
  assert.equal(parseArgs([]).updateCode, false);
});

test('update-code: parseArgs refusals E1-E3 are exit 2 with the exact messages', () => {
  assert.throws(
    () => parseArgs(['--update-code']),
    exitAndMessage('--name is required with --update-code — which deployed relay Worker should be updated?', 2)
  );
  assert.throws(
    () => parseArgs(['--update-code', '--name', 'relay-a', '--provision-only', '--home-port', '8787']),
    exitAndMessage('--update-code and --provision-only cannot be combined.', 2)
  );
  assert.throws(
    () => parseArgs(['--update-code', '--name', 'relay-a', '--home-port', '8787']),
    exitAndMessage('--home-port applies only to --provision-only.', 2)
  );
  assert.throws(() => parseArgs(['--update-code', '--name', '-bad-']), /not a valid worker name/);
});

test('update-code: resolveUpdateTarget picks the local or the provisioned config', () => {
  const a = liveFor('relay-a');
  const b = liveFor('relay-b');
  const local = setupMod.resolveUpdateTarget('relay-a', { localText: a, provisionText: null, gatewayText: null });
  assert.deepEqual(local, { which: 'local', text: a });
  const prov = setupMod.resolveUpdateTarget('relay-b', { localText: a, provisionText: b });
  assert.deepEqual(prov, { which: 'provision', text: b });
});

test('update-code: resolveUpdateTarget refusals X1-X5, in order, exit 2, exact messages', () => {
  const r = (name, texts) => () => setupMod.resolveUpdateTarget(name, texts);
  const a = liveFor('relay-a');
  // X1: both literals and the parsed gateway name (gateway beats everything).
  assert.throws(r('gateway', { localText: liveFor('gateway') }), exitAndMessage('refusing to update "gateway": it is the gateway', 2));
  assert.throws(r('pa-gateway', {}), exitAndMessage('refusing to update "pa-gateway": it is the gateway', 2));
  assert.throws(
    r('my-gw', { localText: liveFor('my-gw'), gatewayText: 'name = "my-gw"\nmain = "gateway.js"\n' }),
    exitAndMessage('refusing to update "my-gw": it is the gateway', 2)
  );
  // X2
  const x2 =
    'refusing to update "relay-z": this tree has no live config for it (relay/wrangler.toml or relay/wrangler.relay-z.toml naming it) — update only redeploys a Worker this tree already deployed';
  assert.throws(r('relay-z', { localText: a }), exitAndMessage(x2, 2));
  assert.throws(r('relay-z', {}), exitAndMessage(x2, 2));
  // X3
  assert.throws(
    r('relay-a', { localText: a, provisionText: a }),
    exitAndMessage('refusing to update "relay-a": both relay/wrangler.toml and relay/wrangler.relay-a.toml name it', 2)
  );
  // X4
  assert.throws(
    r('relay-a', { localText: a.replace(/^main[ \t]*=[^\r\n]*/m, 'main = "other.js"') }),
    exitAndMessage('refusing to update "relay-a": its live config does not deploy worker.js', 2)
  );
  assert.throws(
    r('relay-a', { localText: a.replace(/^main[ \t]*=[^\r\n]*\r?\n/m, '') }),
    exitAndMessage('refusing to update "relay-a": its live config does not deploy worker.js', 2)
  );
  // X5
  assert.throws(
    r('relay-a', { localText: `${a}\n[vars]\nRELAY_SECRET = "plain"\n` }),
    exitAndMessage(
      'refusing to update "relay-a": its live config sets RELAY_SECRET as a plain variable, which would replace the Worker\'s secret',
      2
    )
  );
});

test('update-code: local happy path deploys the live config once and writes nothing', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeUpdateWorld({ local: liveFor('relay-a') });
    try {
      const roots = [world.home, world.relayDir];
      const before = snapshotTree(roots);
      const { stub, calls } = makeUpdateStub();
      const savedWrite = process.stdout.write;
      let printed = '';
      process.stdout.write = (chunk) => {
        printed += String(chunk);
        return true;
      };
      try {
        await setupMod.runUpdate(parseArgs(['--update-code', '--name', 'relay-a']), updateDeps(world, stub));
      } finally {
        process.stdout.write = savedWrite;
      }
      // SPEC §7 WP-D step 2: the operator expects both lines.
      assert.ok(printed.includes('relay answers — live'), printed);
      assert.ok(printed.includes('[update] Done. Prove it:'), printed);
      assert.deepEqual(
        calls.map((c) => c.args),
        [['whoami'], ['deploy', '--config', join(world.relayDir, 'wrangler.toml')]]
      );
      const deployCall = calls[1];
      assert.equal(deployCall.opts.useLiveConfig, false);
      assert.equal(deployCall.opts.authEnv.CLOUDFLARE_ACCOUNT_ID, FAKE_ACCOUNT);
      const after = snapshotTree(roots);
      assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), 'no file created or removed');
      for (const [k, v] of before) assert.equal(after.get(k), v, `unchanged: ${k}`);
    } finally {
      cleanupWorld(world);
    }
  });
});

test('update-code: a provisioned target deploys its own wrangler.<name>.toml', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeUpdateWorld({ local: liveFor('relay-a'), provisioned: { 'relay-b': liveFor('relay-b') } });
    try {
      const { stub, calls } = makeUpdateStub();
      await setupMod.runUpdate(parseArgs(['--update-code', '--name', 'relay-b']), updateDeps(world, stub));
      assert.deepEqual(calls[1].args, ['deploy', '--config', join(world.relayDir, 'wrangler.relay-b.toml')]);
      assert.equal(calls.length, 2);
    } finally {
      cleanupWorld(world);
    }
  });
});

test('update-code: refusals through runUpdate exit 2 with zero wrangler calls', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeUpdateWorld({ local: liveFor('relay-a') });
    try {
      for (const name of ['relay-z', 'gateway', 'pa-gateway']) {
        const { stub, calls } = makeUpdateStub();
        await assert.rejects(
          setupMod.runUpdate(parseArgs(['--update-code', '--name', name]), updateDeps(world, stub)),
          (err) => err.exitCode === 2 && /^refusing to update /.test(err.message)
        );
        assert.equal(calls.length, 0, `${name}: no wrangler call before the refusal`);
      }
    } finally {
      cleanupWorld(world);
    }
  });
});

test('update-code: refusals X3-X5 through runUpdate also make zero wrangler calls and write nothing', async () => {
  await withoutCfProcessEnv(async () => {
    const cases = {
      x3: { local: liveFor('relay-a'), provisioned: { 'relay-a': liveFor('relay-a') } },
      x4: { local: liveFor('relay-a').replace(/^main[ \t]*=[^\r\n]*/m, 'main = "other.js"') },
      x5: { local: `${liveFor('relay-a')}\nRELAY_SECRET = "x"\n` },
    };
    for (const [label, spec] of Object.entries(cases)) {
      const world = makeUpdateWorld(spec);
      try {
        const roots = [world.home, world.relayDir];
        const before = snapshotTree(roots);
        const { stub, calls } = makeUpdateStub();
        await assert.rejects(
          setupMod.runUpdate(parseArgs(['--update-code', '--name', 'relay-a']), updateDeps(world, stub)),
          (err) => err.exitCode === 2,
          label
        );
        assert.equal(calls.length, 0, label);
        assert.deepEqual(snapshotTree(roots), before, `${label}: nothing written`);
      } finally {
        cleanupWorld(world);
      }
    }
  });
});

test('update-code: deploy failure, missing URL and a dead /healthz are exit 1', async () => {
  await withoutCfProcessEnv(async () => {
    const world = makeUpdateWorld({ local: liveFor('relay-a') });
    try {
      const args = parseArgs(['--update-code', '--name', 'relay-a']);
      const failing = makeUpdateStub({ deployResult: { code: 1, stdout: '', stderr: 'boom: something broke' } });
      await assert.rejects(
        setupMod.runUpdate(args, updateDeps(world, failing.stub)),
        (err) => err.exitCode === 1
      );
      const noUrl = makeUpdateStub({ deployResult: { code: 0, stdout: 'Uploaded relay-a\n', stderr: '' } });
      await assert.rejects(
        setupMod.runUpdate(args, updateDeps(world, noUrl.stub)),
        exitAndMessage(
          'The deploy succeeded but no workers.dev URL was printed. Check the Worker by hand: GET <its URL>/healthz must answer {"ok":true}.',
          1
        )
      );
      let probes = 0;
      const dead = makeUpdateStub();
      await assert.rejects(
        setupMod.runUpdate(
          args,
          updateDeps(world, dead.stub, {
            probeHealthz: async () => {
              probes += 1;
              return false;
            },
            healthzTimeoutMs: 0,
          })
        ),
        exitAndMessage(MSG_HEALTHZ, 1)
      );
      assert.equal(probes, 1, 'a zero timeout means exactly one probe');
    } finally {
      cleanupWorld(world);
    }
  });
});

test('update-code: structural pin — runUpdate has no write, secret, bucket, scheduler or provisioning path', () => {
  const src = sliceFunctionSource('export async function runUpdate(');
  assert.ok(src.length > 200, 'runUpdate source sliced');
  assert.ok(
    !/writeFileSync|renameSync|mkdirSync|randomBytes|appendToSecretsEnv|parseSecretsValue|schtasks|relay_start|relay-provision|liveConfigPathCache|'secret'|'r2'/.test(src),
    'runUpdate must not contain any write, secret, bucket, scheduler or bundle path'
  );
  assert.equal(src.split("'deploy'").length - 1, 1, "exactly one 'deploy' wrangler call");
  assert.ok(!/spawnCapture|\bspawn\(/.test(src), 'no direct spawn');
});

test('update-code: main() without --name exits 2 with the E1 message before any work', async () => {
  const saved = process.stderr.write;
  let captured = '';
  process.stderr.write = (chunk) => {
    captured += String(chunk);
    return true;
  };
  try {
    assert.equal(await setupMod.main(['--update-code']), 2);
  } finally {
    process.stderr.write = saved;
  }
  assert.ok(captured.includes('--name is required with --update-code'), captured);
});
