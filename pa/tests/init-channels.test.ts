// W5 WP-1 gate G1.4 — fresh-install channel posture (D12/D7/D8).
// A real `pa init` subprocess on a temp PA_HOME must produce a config.yaml
// containing the §1.1-addendum lines verbatim (telegram enabled: false, pwa
// enabled: true, default_mint_channel: pwa, inbox_topic: "0_0"), a registry
// with 0_0 seeded, and a secrets.env carrying a PA_OPERATOR_USER_ID line.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';

/** pa/dist/bin/pa.js whether this test runs compiled (dist/tests → ../bin)
 *  or from source (tests → ../dist/bin). */
const PA_BIN = __dirname.includes('dist')
  ? join(__dirname, '..', 'bin', 'pa.js')
  : join(__dirname, '..', 'dist', 'bin', 'pa.js');

let tempHome = '';

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'pa-init-channels-'));
});

afterEach(() => {
  rmSync(tempHome, { recursive: true, force: true });
});

function runInit(): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== 'NODE_TEST_CONTEXT') env[k] = v;
  }
  env['PA_HOME'] = tempHome;
  const res = spawnSync(process.execPath, [PA_BIN, 'init'], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('pa init — channels install shape (W5)', () => {
  it('config.yaml contains the §1.1-addendum verbatim lines', () => {
    const r = runInit();
    assert.equal(r.status, 0, `pa init failed: ${r.stderr}\n${r.stdout}`);
    const configText = readFileSync(join(tempHome, 'config.yaml'), 'utf8').replace(/\r\n/g, '\n');
    for (const line of [
      'channels:',
      '  default_mint_channel: pwa',
      '  telegram:',
      '    enabled: false',
      '    control: false',
      '    # default_conversation: "<chatId>_0"   # required only when telegram.enabled: true',
      '  pwa:',
      '    enabled: true',
      '    default_conversation: "0_0"',
      'voice_inbox:',
      '  inbox_topic: "0_0"',
    ]) {
      assert.ok(configText.includes(line), `config.yaml missing verbatim line: ${line}`);
    }
  });

  it('the scaffolded config parses to the PWA-primary posture', () => {
    const r = runInit();
    assert.equal(r.status, 0, `pa init failed: ${r.stderr}`);
    const config = parseYaml(readFileSync(join(tempHome, 'config.yaml'), 'utf8'));
    assert.equal(config.channels.default_mint_channel, 'pwa');
    assert.equal(config.channels.telegram.enabled, false);
    assert.equal(config.channels.telegram.control, false);
    assert.equal(config.channels.pwa.enabled, true);
    assert.equal(config.channels.pwa.default_conversation, '0_0');
    assert.equal(config.voice_inbox.inbox_topic, '0_0');
    assert.equal('conversation_mode' in config.voice_inbox, false, 'the scaffold carries no conversation_mode key');
  });

  it('the topic registry has 0_0 seeded as the pwa ops inbox lane', () => {
    const r = runInit();
    assert.equal(r.status, 0, `pa init failed: ${r.stderr}`);
    const registryPath = join(tempHome, 'telegram-topic-names.json');
    assert.ok(existsSync(registryPath), 'registry file must exist after init');
    const raw = JSON.parse(readFileSync(registryPath, 'utf8'));
    assert.deepEqual(raw['0']?.['0'], {
      name: 'Inbox',
      channel: 'pwa',
      kind: 'ops',
      seed_id: 'pwa-inbox',
      tokens: [],
      hidden: false,
    });
  });

  it('secrets.env carries a PA_OPERATOR_USER_ID line', () => {
    const r = runInit();
    assert.equal(r.status, 0, `pa init failed: ${r.stderr}`);
    const secrets = readFileSync(join(tempHome, 'secrets.env'), 'utf8');
    assert.ok(/PA_OPERATOR_USER_ID/.test(secrets), 'secrets.env must name PA_OPERATOR_USER_ID');
    // a673110 removed the conditional-TELEGRAM scaffold (2026-11-15); the end
    // state is: NO uncommented TELEGRAM_* line survives in the generated file
    // (tombstone comments only). Pin that, not the deleted wording.
    const liveTelegram = secrets.split('\n').filter((l) => /^TELEGRAM_/.test(l.trim()));
    assert.deepEqual(liveTelegram, [], 'no live TELEGRAM_* line may ship in the secrets scaffold');
  });
});
