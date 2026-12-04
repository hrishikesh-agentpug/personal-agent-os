/**
 * e2e-telegram-disabled — telegram-optional-channel wave 5, WP-5 (spec:
 * plans/2026-09-27-telegram-optional-channel-W5-SPEC.md §WP-5). The REQUIRED
 * hermetic `enabled:false` install-shape E2E — plan gate (a) made mechanical.
 *
 * Exercises SHIPPED reality against a temp PA_HOME under os.tmpdir() with
 * real subprocesses: `pa init` (its PRODUCT, not a hand-built fixture),
 * `pa health`, `pa conversation mint`, `pa pair`, the voice-inbox pairing
 * exchange, the delivery demux, route_task.py, `pa topic-task`, the
 * staleness ledger scan, `pa svc status`.
 *
 * Subprocess-env doctrine (spec §0.34 + the CI-leak memory):
 *   - EVERY subprocess gets a FRESH env object built by childEnv() —
 *     NODE_TEST_CONTEXT stripped (it darkens nested `node --test`),
 *     PA_* / TELEGRAM_* / proxy vars cleared, PA_HOME pointed at the temp
 *     fixture, PA_TELEGRAM_PROXY/https_proxy pinned at a dead loopback port
 *     so an accidental telegram send fails fast instead of hanging (G5.2).
 *   - process.env on the runner is never mutated.
 *
 * Sequential steps under ONE test — later steps consume earlier artifacts
 * (minted lane, pairing code, ledger tenant/task). Any failed assert exits
 * the run non-zero.
 *
 * Negative control (G5.1): run the file with W5_FIXTURE_PWA_ENABLED=0 —
 * step 2 rewrites the fixture config's `pwa.enabled: true` to `false`.
 * Steps 4 and 7 MUST then fail; evidence recorded in the W5 E2E REPORT.
 *
 * Landed-vs-spec divergences exercised here (recorded in the report §7):
 *   - DeliveryResult carries `delivered` (boolean), not `ok` — the spec
 *     step-7 wording "result.ok" is prose; the landed field binds.
 *   - route-queue lines carry `chat_id`/`thread_id`, not a `target` field —
 *     the assert keys on `chat_id===0` + `thread_id` digits.
 *   - task_complete.py's TENANT_ID_RE (^t-\d+$) cannot resolve a non-digit
 *     PA_OPERATOR_USER_ID principal, so step 7 pins PA_VOICE_INBOX_TENANT to
 *     a seeded digit tenant (the script's documented override).
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync, appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

// dist/tests/e2e-telegram-disabled.test.js → pa/dist → pa → <repo>
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const PA_EXE = process.execPath;
const PA_CLI = join(REPO_ROOT, 'pa', 'dist', 'bin', 'pa.js');
const ROUTE_TASK = join(REPO_ROOT, 'projects', 'voice-inbox', 'scripts', 'route_task.py');
/** ESM children import() module specifiers — backslashes break import(); file URLs only. */
const fileUrl = (p: string): string => pathToFileURL(p).href;
const VI_LEDGER_JS = fileUrl(join(REPO_ROOT, 'projects', 'voice-inbox', 'dist', 'ledger.js'));
const VI_IDENTITY_JS = fileUrl(join(REPO_ROOT, 'projects', 'voice-inbox', 'dist', 'identity.js'));
const PA_OO_JS = fileUrl(join(REPO_ROOT, 'pa', 'dist', 'src', 'lib', 'operator-output.js'));
const PA_STALE_JS = fileUrl(join(REPO_ROOT, 'pa', 'dist', 'src', 'lib', 'maintenance', 'jobs', 'staleness-check.js'));
const PA_REGISTRY_JS = fileUrl(join(REPO_ROOT, 'pa', 'dist', 'src', 'lib', 'maintenance', 'registry.js'));
const PA_CHANNELS_JS = fileUrl(join(REPO_ROOT, 'pa', 'dist', 'src', 'lib', 'channels.js'));
const PA_CONFIG_JS = fileUrl(join(REPO_ROOT, 'pa', 'dist', 'src', 'config.js'));
const PY_EXE = process.env.PA_PYTHON || 'python';

const NEG_CONTROL = process.env.W5_FIXTURE_PWA_ENABLED === '0';
const PRINCIPAL = 'pa-e2e-w5';
const DIGIT_TENANT = 't-999'; // step-7 override tenant — see header divergence note

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** Fresh env per subprocess — never a mutation of process.env on the runner.
 *  Clears PA_ / TELEGRAM_ / proxy leftovers, pins PA_HOME + dead-loopback proxy. */
function childEnv(fixtureHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === 'NODE_TEST_CONTEXT') continue;
    if (/^PA_/i.test(k)) continue;
    if (/^TELEGRAM_/i.test(k)) continue;
    if (/^(https?_proxy|all_proxy|no_proxy|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(k)) continue;
    if (/^VOICE_INBOX_/i.test(k)) continue;
    env[k] = v;
  }
  env['PA_HOME'] = fixtureHome;
  // G5.2 — dead loopback proxy: an accidental telegram call fails fast.
  env['PA_TELEGRAM_PROXY'] = 'http://127.0.0.1:9';
  env['https_proxy'] = 'http://127.0.0.1:9';
  env['HTTPS_PROXY'] = 'http://127.0.0.1:9';
  env['http_proxy'] = 'http://127.0.0.1:9';
  env['HTTP_PROXY'] = 'http://127.0.0.1:9';
  for (const [k, v] of Object.entries(extra)) env[k] = v;
  return env;
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 120_000): RunResult {
  const r = spawnSync(file, args, {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    cwd: REPO_ROOT,
  });
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ? String(r.error) : undefined,
  };
}

function runPa(fixtureHome: string, args: string[], extra: Record<string, string> = {}, timeoutMs = 120_000): RunResult {
  return run(PA_EXE, [PA_CLI, ...args], childEnv(fixtureHome, extra), timeoutMs);
}

/** One JS child evaluated as a MODULE (voice-inbox dist is ESM; pa dist is
 *  CJS — import() handles both). Prints RESULT_JSON:<json> as the last line. */
function runMjs(fixtureHome: string, source: string, extra: Record<string, string> = {}, timeoutMs = 120_000): { result: RunResult; json: any } {
  const result = run(process.execPath, ['--input-type=module', '-e', source], childEnv(fixtureHome, extra), timeoutMs);
  let json: any = null;
  const marker = 'RESULT_JSON:';
  for (const line of result.stdout.split(/\r?\n/).reverse()) {
    const idx = line.indexOf(marker);
    if (idx === -1) continue;
    try { json = JSON.parse(line.slice(idx + marker.length)); } catch { json = null; }
    break;
  }
  return { result, json };
}

function paCliEnv(fixtureHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return childEnv(fixtureHome, extra);
}

// ---------------------------------------------------------------------------

test('W5 WP-5: hermetic telegram-disabled install-shape E2E', async (t) => {
  // Step 1 — temp PA_HOME scaffold (empty dir under os.tmpdir()).
  const home = mkdtempSync(join(tmpdir(), 'pa-e2e-w5-'));
  const pairingPath = join(home, 'voice-inbox', 'pairing-codes.json');
  const ledgerDb = join(home, 'voice-inbox', 'ledger.sqlite');
  const registryPath = join(home, 'telegram-topic-names.json');
  const configPath = join(home, 'config.yaml');
  const secretsPath = join(home, 'secrets.env');
  const dlqPath = join(home, 'voice-inbox', 'delivery-dlq.jsonl');
  const queuePwa = join(home, 'voice-inbox', 'route-queue-pwa.jsonl');
  const queueTg = join(home, 'voice-inbox', 'route-queue.jsonl');
  const ledgerJsonPath = join(home, 'maintenance-state.json');
  t.after(() => { try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } });
  assert.ok(existsSync(home), 'step 1: temp PA_HOME scaffold exists');
  t.diagnostic(`fixture PA_HOME: ${home}${NEG_CONTROL ? ' (NEGATIVE CONTROL: pwa.enabled forced false)' : ''}`);

  let mintedKey = '';
  let pairCode = '';
  let seededTaskId = '';

  await t.test('step 2: pa init produces the shipped install shape', () => {
    const r = runPa(home, ['init'], {}, 180_000);
    assert.equal(r.status, 0, `pa init exit 0 (stdout tail: ${r.stdout.slice(-400)} | stderr: ${r.stderr.slice(-400)})`);

    const config = readFileSync(configPath, 'utf8');
    // §1.1-addendum verbatim lines.
    assert.match(config, /^channels:$/m, 'config.yaml: channels: block present');
    assert.match(config, /^  default_mint_channel: pwa$/m, 'default_mint_channel: pwa verbatim');
    assert.match(config, /^  telegram:\n    enabled: false/m, 'telegram.enabled: false verbatim');
    assert.match(config, /^  pwa:\n    enabled: true\n    default_conversation: "0_0"$/m, 'pwa enabled+default verbatim');
    assert.match(config, /^voice_inbox:\n  inbox_topic: "0_0"/m, 'voice_inbox.inbox_topic "0_0" verbatim');

    // Registry has 0_0 seeded (D7).
    const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
    assert.ok(registry['0']?.['0'], 'registry has 0_0 row');
    assert.equal(registry['0']['0'].channel, 'pwa', '0_0 channel=pwa');
    assert.equal(registry['0']['0'].kind, 'ops', '0_0 kind=ops');
    assert.equal(registry['0']['0'].seed_id, 'pwa-inbox', '0_0 seed_id=pwa-inbox');

    // secrets.env exists — operator fills the principal (placeholder-then-fill contract).
    assert.ok(existsSync(secretsPath), 'secrets.env exists');
    appendFileSync(secretsPath, `\nPA_OPERATOR_USER_ID=${PRINCIPAL}\n`, 'utf8');

    if (NEG_CONTROL) {
      // G5.1 fixture flip: pwa.enabled true → false. Everything else identical.
      const flipped = config.replace(
        /^(  pwa:\n    enabled: )true$/m,
        '$1false',
      );
      assert.notEqual(flipped, config, 'negative control: pwa.enabled rewrite applied');
      writeFileSync(configPath, flipped, 'utf8');
    }
  });

  await t.test('step 3: pa health reports zero FAIL and NO bot rows (WP-12: the bot checks are gone)', () => {
    const r = runPa(home, ['health', '--no-color'], {}, 180_000);
    const lines = r.stdout.split(/\r?\n/);
    const failLines = lines.filter((l) => l.includes('[FAIL]'));
    assert.deepEqual(failLines, [], `zero FAIL lines (got: ${failLines.join(' | ')})`);
    assert.doesNotMatch(r.stdout, /bot-process|bot-log/, 'WP-12: no bot-process/bot-log row exists to read "absent by design" any more');
  });

  await t.test('step 4: pa conversation mint --channel pwa mints a 0_<n> lane', () => {
    const r = runPa(home, ['conversation', 'mint', '--name', 'w5-e2e', '--channel', 'pwa']);
    assert.equal(r.status, 0, `mint exit 0 (stderr: ${r.stderr.slice(-300)})`);
    const m = /^(\S+) (0_\d+) channel=pwa name=w5-e2e\s*$/m.exec(r.stdout);
    assert.ok(m, `mint stdout names a 0_<n> key (got: ${r.stdout.trim().slice(-200)})`);
    mintedKey = m[2];
    const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
    const thread = mintedKey.slice(2);
    const row = registry['0']?.[thread];
    assert.ok(row, `registry has ${mintedKey} row`);
    assert.equal(row.name, 'w5-e2e', 'minted row name');
    assert.equal(row.channel, 'pwa', 'minted row channel');
  });

  await t.test('step 5: pa pair mints a code bound to the operator principal', () => {
    const r = runPa(home, ['pair']);
    assert.equal(r.status, 0, `pa pair exit 0 (stderr: ${r.stderr.slice(-300)})`);
    const m = /Pairing code: ([A-Z2-9]{8}) \(expires in (\d+) minutes\)/.exec(r.stdout);
    assert.ok(m, `code-shape stdout (got: ${r.stdout.trim().slice(-200)})`);
    pairCode = m[1];
    assert.match(r.stdout, /principal: pa-e2e-w5/, 'principal line names the secrets.env value');
    const entries = JSON.parse(readFileSync(pairingPath, 'utf8'));
    assert.ok(Array.isArray(entries) && entries.length === 1, 'pairing-codes.json has exactly one entry');
    const e = entries[0];
    assert.equal(e.code, pairCode, 'entry carries the minted code');
    assert.equal(e.telegram_chat_id, 0, 'telegram_chat_id === 0 (telegram-less mint)');
    assert.equal(e.telegram_user_id, PRINCIPAL, 'telegram_user_id stores the principal verbatim');
  });

  await t.test('step 6: exchangePairingCode consumes the minted code end-to-end', () => {
    const src = `
      import { openLedger, upsertTenant } from ${JSON.stringify(VI_LEDGER_JS)};
      import { exchangePairingCode } from ${JSON.stringify(VI_IDENTITY_JS)};
      const db = openLedger(${JSON.stringify(ledgerDb)});
      // Seed the digit tenant step 7's PA_VOICE_INBOX_TENANT override needs —
      // task_complete.py's TENANT_ID_RE (^t-\\d+$) cannot resolve a non-digit
      // principal (landed limitation, report §7).
      upsertTenant(db, { telegramUserId: 999, telegramChatId: 0, displayName: 'w5-e2e override' });
      const res = exchangePairingCode(db, ${JSON.stringify(pairCode)}, {
        pairingCodesPath: ${JSON.stringify(pairingPath)},
        sessionTtlHours: 168,
      });
      db.close();
      console.log('RESULT_JSON:' + JSON.stringify(res));
    `;
    const { result, json } = runMjs(home, src);
    assert.equal(result.status, 0, `exchange child exit 0 (stderr: ${result.stderr.slice(-300)})`);
    assert.ok(json, `RESULT_JSON emitted (stdout: ${result.stdout.slice(-300)})`);
    assert.equal(json.ok, true, `exchange ok (got ${JSON.stringify(json)})`);
    assert.equal(json.tenantId, `t-${PRINCIPAL}`, 'tenant t-<principal> minted');
    // Single-use: the file entry is gone.
    const entries = JSON.parse(readFileSync(pairingPath, 'utf8'));
    assert.equal(entries.length, 0, 'redeemed entry removed from pairing-codes.json');
  });

  await t.test('step 7: deliverOperatorOutput carries pwa with a real card, zero DLQ', () => {
    const src = `
      const mod = await import(${JSON.stringify(PA_OO_JS)});
      const fn = mod.deliverOperatorOutput ?? mod.default?.deliverOperatorOutput;
      const res = await fn({ subject: 'w5-e2e', body: 'w5 e2e delivery probe' });
      console.log('RESULT_JSON:' + JSON.stringify(res));
    `;
    const { result, json } = runMjs(home, src, { PA_VOICE_INBOX_TENANT: DIGIT_TENANT }, 180_000);
    assert.equal(result.status, 0, `deliver child exit 0 (stderr: ${result.stderr.slice(-300)})`);
    assert.ok(json, `RESULT_JSON emitted (stdout: ${result.stdout.slice(-300)})`);
    // Landed DeliveryResult field is `delivered` (spec prose said ok).
    assert.equal(json.delivered, true, `delivered===true (got ${JSON.stringify(json)})`);
    assert.equal(json.channel, 'pwa', `channel==='pwa' (got channel=${json.channel})`);
    // Discriminating assert (G5.1): under pwa.enabled:false the demux still
    // delivers fail-open on the pwa transport (identical result fields) but
    // warns "channel pwa disabled but demotion checks failed" on stderr —
    // that warning is the ONLY shipped observable that differs, so the clean
    // absence of it is what this step asserts.
    assert.doesNotMatch(result.stderr, /demotion checks failed/, 'no fail-open demotion warning on stderr');
    assert.ok(!existsSync(dlqPath) || readFileSync(dlqPath, 'utf8').trim() === '', 'delivery-dlq.jsonl absent-or-empty');
  });

  await t.test('step 8: route_task.py --create-topic lands a pwa queue line', () => {
    // Seed a root task — route_task requires a real task row (state received).
    const seedSrc = `
      import { openLedger, createTask } from ${JSON.stringify(VI_LEDGER_JS)};
      const db = openLedger(${JSON.stringify(ledgerDb)});
      const task = createTask(db, 't-pa-e2e-w5', { source: 'text', requestText: 'w5 e2e ping' });
      db.close();
      console.log('RESULT_JSON:' + JSON.stringify({ task_id: task.task_id }));
    `;
    const seeded = runMjs(home, seedSrc);
    assert.equal(seeded.result.status, 0, `seed child exit 0 (stderr: ${seeded.result.stderr.slice(-300)})`);
    assert.ok(seeded.json?.task_id, `seeded task id (stdout: ${seeded.result.stdout.slice(-200)})`);
    seededTaskId = seeded.json.task_id;

    const pwaBefore = existsSync(queuePwa) ? readFileSync(queuePwa, 'utf8').split(/\r?\n/).filter(Boolean).length : 0;
    const tgBefore = existsSync(queueTg) ? readFileSync(queueTg, 'utf8').split(/\r?\n/).filter(Boolean).length : 0;

    const r = run(PY_EXE, [
      ROUTE_TASK,
      '--task', seededTaskId,
      '--topic', '0_0',
      '--create-topic',
      // Title-Case: validate_topic_name's shape gate requires leading capitals
      // (spec's lowercase prose example would refuse the mint to the bucket).
      '--topic-name', 'W5 E2E',
      '--reason', 'e2e',
    ], paCliEnv(home), 120_000);
    assert.equal(r.status, 0, `route_task exit 0 (stderr: ${r.stderr.slice(-400)})`);

    const pwaLines = existsSync(queuePwa)
      ? readFileSync(queuePwa, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const tgLines = existsSync(queueTg)
      ? readFileSync(queueTg, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
      : [];
    assert.equal(pwaLines.length, pwaBefore + 1, 'route-queue-pwa.jsonl +1 line');
    assert.equal(tgLines.length, tgBefore, 'route-queue.jsonl zero new lines (or absent)');
    const entry = pwaLines[pwaLines.length - 1];
    // Landed queue-line shape: chat_id/thread_id fields (spec's "target" prose
    // names the composed destination). chat_id 0 = pwa lane space.
    assert.equal(entry.chat_id, 0, `queue line targets a 0_* lane (chat_id=${entry.chat_id})`);
    assert.match(String(entry.thread_id), /^\d+$/, 'thread_id is numeric');
    assert.equal(entry.task_id, seededTaskId, 'line carries the seeded task id');
    assert.equal(entry.fallback_from, undefined, 'no fallback_from stamped');
  });

  await t.test('step 9a: pa topic-task add with delivery disabled refuses and writes nothing to the store', () => {
    const r = runPa(home, ['topic-task', 'add', '0_0', '--title', 'x', '--prompt', 'y'], { PA_NOTIFY_DISABLED: '1' });
    assert.equal(r.status, 3, `exit 3 (got ${r.status}; stderr: ${r.stderr.slice(-300)})`);
    assert.match(r.stderr, /Error: follow-up card not delivered \(disabled\)/, 'not-delivered text');
    assert.ok(!existsSync(join(home, 'topic-tasks', '0_0.json')), 'the undrained topic-task store is never written');
  });

  await t.test('step 9b: pa topic-task add starts a real follow-up turn (card + resumed conversation)', () => {
    const pwaBefore = existsSync(queuePwa) ? readFileSync(queuePwa, 'utf8').split(/\r?\n/).filter(Boolean).length : 0;
    const r = runPa(
      home,
      ['topic-task', 'add', '0_0', '--created-by', 'cli', '--title', 'E2E follow-up', '--prompt', 'Reply ok.'],
      { PA_VOICE_INBOX_TENANT: DIGIT_TENANT },
      180_000,
    );
    assert.equal(r.status, 0, `exit 0 (got ${r.status}; stderr: ${r.stderr.slice(-400)})`);
    const m = /^Started follow-up (vi-[0-9a-f]{12}) in 0_0$/m.exec(r.stdout);
    assert.ok(m, `stdout names the started conversation (got: ${r.stdout.trim().slice(-300)})`);
    const conversationId = m[1];

    const src = `
      import { openLedger, listConversationTasks } from ${JSON.stringify(VI_LEDGER_JS)};
      const db = openLedger(${JSON.stringify(ledgerDb)});
      const tasks = listConversationTasks(db, ${JSON.stringify(DIGIT_TENANT)}, ${JSON.stringify(conversationId)});
      db.close();
      console.log('RESULT_JSON:' + JSON.stringify(tasks.map((x) => ({ task_id: x.task_id, request_text: x.request_text }))));
    `;
    const { result, json } = runMjs(home, src);
    assert.equal(result.status, 0, `ledger child exit 0 (stderr: ${result.stderr.slice(-300)})`);
    assert.ok(Array.isArray(json) && json.length >= 2, `conversation holds the card + the resumed turn (got ${JSON.stringify(json)})`);
    const newest = json[json.length - 1];
    assert.equal(newest.request_text, 'Reply ok.', 'the newest task carries the follow-up prompt as its request');

    const pwaLines = existsSync(queuePwa)
      ? readFileSync(queuePwa, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
      : [];
    assert.equal(pwaLines.length, pwaBefore + 1, 'route-queue-pwa.jsonl gained one line');
    assert.equal(pwaLines[pwaLines.length - 1].task_id, newest.task_id, 'the queue line is the resumed turn');
    assert.ok(!existsSync(join(home, 'topic-tasks', '0_0.json')), 'the undrained topic-task store is never written');
  });

  await t.test('step 9c: two follow-ups with the same title but different prompts each start their own turn', () => {
    const env = { PA_VOICE_INBOX_TENANT: DIGIT_TENANT };
    const a = runPa(home, ['topic-task', 'add', '0_0', '--created-by', 'cli', '--title', 'Same title', '--prompt', 'First prompt.'], env, 180_000);
    assert.equal(a.status, 0, `first add exit 0 (got ${a.status}; stderr: ${a.stderr.slice(-300)})`);
    assert.match(a.stdout, /^Started follow-up vi-[0-9a-f]{12} in 0_0$/m, 'first add starts a turn');
    const b = runPa(home, ['topic-task', 'add', '0_0', '--created-by', 'cli', '--title', 'Same title', '--prompt', 'Second prompt.'], env, 180_000);
    assert.equal(b.status, 0, `second add exit 0 (got ${b.status}; stderr: ${b.stderr.slice(-300)})`);
    assert.match(b.stdout, /^Started follow-up vi-[0-9a-f]{12} in 0_0$/m, `a different prompt is never deduped away (got: ${b.stdout.trim().slice(-200)})`);
  });

  await t.test('step 10: staleness scan flags the stale pa-host job under the disabled-channel config (bot-host exclusion is vacuous post-WP-07)', () => {
    // Seed maintenance-state.json: a STALE pa-host job + a FRESH pa job.
    // WP-07 re-home (2026-11-15): weekly-learn is a pa-host job; zero bot-host
    // rows exist, so excludeHosts:['bot'] no longer shapes the flagged list.
    const nowMs = Date.now();
    const ledger = {
      version: 1,
      jobs: {
        'weekly-learn': { lastRunAt: new Date(nowMs - 60 * 60 * 1000).toISOString() },
        'bus-prune': { lastRunAt: new Date(nowMs - 60 * 1000).toISOString() },
      },
    };
    writeFileSync(ledgerJsonPath, JSON.stringify(ledger), 'utf8');

    const src = `
      const { readFileSync } = await import('node:fs');
      // Import ORDER matters: registry.js is evaluated first so the
      // staleness-check→scheduler→registry cycle resolves with
      // stalenessCheckJob defined (importing staleness-check first leaves a
      // hole in MAINTENANCE_JOBS — observed live while building this test).
      const reg = await import(${JSON.stringify(PA_REGISTRY_JS)});
      const stale = await import(${JSON.stringify(PA_STALE_JS)});
      const cfgMod = await import(${JSON.stringify(PA_CONFIG_JS)});
      const ledger = JSON.parse(readFileSync(${JSON.stringify(ledgerJsonPath)}, 'utf8'));
      const jobs = reg.MAINTENANCE_JOBS ?? reg.default?.MAINTENANCE_JOBS;
      const cfg = await cfgMod.loadConfig();
      const flagged = stale.findStaleLedgerJobs(
        ledger, jobs, cfg.maintenance ?? {}, Date.now(),
      );
      console.log('RESULT_JSON:' + JSON.stringify({ flagged }));
    `;
    const { result, json } = runMjs(home, src);
    assert.equal(result.status, 0, `staleness child exit 0 (stderr: ${result.stderr.slice(-300)})`);
    assert.ok(json, `RESULT_JSON emitted (stdout: ${result.stdout.slice(-300)})`);
    // Exact assert: with zero bot-host jobs the exclusion is vacuous and the
    // stale pa-host row flags normally under the disabled-channel config.
    // findStaleLedgerJobs returns ROWS ({name, host, ageMs}) — compare as ids.
    assert.deepEqual(
      (json.flagged as Array<{ host: string; name: string }>).map((r) => `${r.host}/${r.name}`),
      ['pa/weekly-learn'],
      `flagged is exactly the stale pa job (got ${JSON.stringify(json.flagged)})`,
    );
  });

  await t.test('step 11: pa svc status prints three honest rows (bot arm gone — WP-07)', () => {
    const r = runPa(home, ['svc', 'status'], {}, 120_000);
    assert.equal(r.status, 0, `svc status exit 0 (stderr: ${r.stderr.slice(-300)})`);
    for (const name of ['voice-inbox', 'relay', 'catchup']) {
      assert.match(r.stdout, new RegExp(`^${name}\\s+`, 'm'), `row for ${name}`);
    }
    assert.match(r.stdout, /SERVICE\s+STATUS/, 'header row');
    assert.doesNotMatch(r.stdout, /^bot\s+/m, 'no bot row');
  });
});
