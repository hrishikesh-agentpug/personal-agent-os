import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  checkSecrets,
  checkConversationLog,
  checkRefIdLogging,
  checkChannelEngine,
} from '../src/commands/health.js';

/**
 * Channel-wave W5 WP-3 (D13) survivors after the WP-12 bot retirement:
 * the WP-06 mode-less secrets matrix (exactly PA_OPERATOR_USER_ID) and the
 * pwa-only engine row. The bot-process/bot-log check arms and their mode
 * gates died with the bot tree at WP-12 (WP-12-DELETE executed).
 *
 * Distinct from health-cmd.test.ts's channel-verdicts block (W2): that suite
 * pins the absent-channels legacy behavior; this one pins the post-excision
 * secrets matrix and engine row.
 */

const PWA_CFG = '  pwa:\n    enabled: true\n';

describe('channel-aware health verdicts (W5 WP-3, D13; post-WP-12)', () => {
  let home: string;
  let savedPaHome: string | undefined;
  let savedOperator: string | undefined;

  before(async () => {
    home = await mkdtemp(join(tmpdir(), 'pa-health-w5-'));
    savedPaHome = process.env.PA_HOME;
    savedOperator = process.env.PA_OPERATOR_USER_ID;
    process.env.PA_HOME = home;
  });

  after(async () => {
    if (savedPaHome !== undefined) process.env.PA_HOME = savedPaHome;
    else delete process.env.PA_HOME;
    if (savedOperator !== undefined) process.env.PA_OPERATOR_USER_ID = savedOperator;
    else delete process.env.PA_OPERATOR_USER_ID;
    await rm(home, { recursive: true, force: true }).catch(() => {});
  });

  beforeEach(async () => {
    // Determinism: the principal's env leg must not leak between cases.
    delete process.env.PA_OPERATOR_USER_ID;
    for (const f of ['config.yaml', 'secrets.env', 'conversation-history.jsonl', 'app.log.jsonl']) {
      await rm(join(home, f), { force: true });
    }
    await rm(join(home, 'logs'), { recursive: true, force: true });
  });

  async function writeConfig(channelsYaml: string): Promise<void> {
    await writeFile(join(home, 'config.yaml'), `workers: []\nchannels:\n${channelsYaml}`);
  }
  async function writeSecrets(body: string): Promise<void> {
    await writeFile(join(home, 'secrets.env'), body);
  }

  // ---- checkSecrets × the post-excision matrix (WP-06: mode-less, exactly PA_OPERATOR_USER_ID) ----

  it("WP-06: pwa-primary config + PA_OPERATOR_USER_ID only ⇒ zero fails", async () => {
    await writeConfig(PWA_CFG);
    await writeSecrets('PA_OPERATOR_USER_ID=pa-e2e\n');
    const r = await checkSecrets();
    assert.equal(r.name, 'secrets');
    assert.equal(r.status, 'OK', `expected OK, got ${r.status}: ${r.detail}`);
  });

  it("PA_OPERATOR_USER_ID missing ⇒ FAIL naming it (the one required key, mode-less)", async () => {
    await writeConfig(PWA_CFG);
    await writeSecrets('TELEGRAM_BOT_TOKEN=ignored-here\n');
    const r = await checkSecrets();
    assert.equal(r.status, 'FAIL');
    assert.match(r.detail, /PA_OPERATOR_USER_ID/);
    assert.doesNotMatch(r.detail, /mode '/);
  });

  it("PA_OPERATOR_USER_ID in the ENV (no secrets.env) ⇒ OK — the principal resolution order", async () => {
    await writeConfig(PWA_CFG);
    process.env.PA_OPERATOR_USER_ID = 'env-op';
    // No secrets.env at all: the env leg satisfies the only required key.
    const r = await checkSecrets();
    assert.equal(r.status, 'OK', `expected OK, got ${r.status}: ${r.detail}`);
    assert.match(r.detail, /environment/);
  });

  it("no secrets.env + no env ⇒ FAIL names PA_OPERATOR_USER_ID", async () => {
    await writeConfig(PWA_CFG);
    const r = await checkSecrets();
    assert.equal(r.status, 'FAIL');
    assert.match(r.detail, /PA_OPERATOR_USER_ID/);
  });

  it("secrets.env with only a dead-era TELEGRAM token ⇒ FAIL names PA_OPERATOR_USER_ID (no TELEGRAM requirement survives)", async () => {
    await writeConfig(PWA_CFG);
    await writeSecrets('TELEGRAM_BOT_TOKEN=t\n');
    const r = await checkSecrets();
    assert.equal(r.status, 'FAIL');
    const missing = r.detail.split('. Required')[0];
    assert.match(missing, /PA_OPERATOR_USER_ID/);
    assert.doesNotMatch(missing, /TELEGRAM/);
  });

  // ---- the log/traffic checks (mode arms died at WP-12; the plain reads stay) ----

  it('conversation-log absent ⇒ WARN fresh-install line (no bot copy to create it)', async () => {
    const conv = await checkConversationLog();
    assert.equal(conv.status, 'WARN');
    assert.match(conv.detail, /missing/);
  });

  it('ref-id-logging with no message-sent rows ⇒ WARN absence line (idle arms gone)', async () => {
    await writeFile(join(home, 'app.log.jsonl'), '{"level":"info","message":"boot"}\n');
    const ref = await checkRefIdLogging();
    assert.equal(ref.status, 'WARN');
    assert.match(ref.detail, /no "message sent" logs/);
    assert.doesNotMatch(ref.detail, /control plane idle/);
  });

  // ---- engine row (WP-06: pwa-only posture, no telegram suffix) ----

  it("checkChannelEngine verdicts carry NO telegram suffix (pwa-only posture)", async () => {
    await writeConfig('  pwa:\n    enabled: false\n');
    const off = await checkChannelEngine();
    assert.equal(off.status, 'OK');
    assert.equal(off.detail, 'pwa channel not enabled — engine off by design');
    assert.doesNotMatch(off.detail, /telegram/);

    await writeConfig(PWA_CFG);
    const on = await checkChannelEngine();
    assert.equal(on.detail, 'pwa channel engine enabled');
    assert.doesNotMatch(on.detail, /telegram/);
  });
});
