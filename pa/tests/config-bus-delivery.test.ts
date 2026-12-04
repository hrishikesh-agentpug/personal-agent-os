// Bus-delivery config-surface tests (2026-09-26, plans/2026-09-26-bus-delivery-SPEC.md WP-D).
// Covers parseBusDelivery's lenient WARN-AND-SKIP semantics (§4.9) AND the
// wired-into-load witness: a parseBusDelivery that is defined but never merged
// into loadConfig passes a type-only test — the real-load test below is the one
// that can fail. This file is deliberately NEW (not config.test.ts): that file
// carries another session's uncommitted work and is owned by NOBODY in this
// wave (spec §3).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseBusDelivery, loadConfig } from '../src/config.js';
import { createTempPaHome, createTempConfig, cleanup } from './helpers.js';

// Capture console.warn so tests can assert warn COUNT + content.
let warns: string[] = [];
const origWarn = console.warn;

beforeEach(() => {
  warns = [];
  console.warn = (...args: any[]) => { warns.push(args.map(String).join(' ')); };
});

afterEach(() => {
  console.warn = origWarn;
});

describe('parseBusDelivery', () => {
  it('absent block yields empty pins', () => {
    for (const absent of [undefined, null]) {
      const out = parseBusDelivery(absent);
      assert.deepEqual(out.opencode?.endpoint_pins ?? [], [], 'absent block carries no pins');
      assert.equal(Object.keys(out).length, 0, 'absent block parses to {} (spec §4.9)');
      assert.deepEqual(warns, [], 'absent block must not warn');
    }
  });

  it('a full block parses (one pin)', () => {
    const out = parseBusDelivery({ opencode: { endpoint_pins: ['http://127.0.0.1:4096'] } });
    assert.deepEqual(out, { opencode: { endpoint_pins: ['http://127.0.0.1:4096'] } });
    assert.deepEqual(warns, [], 'a valid block must not warn');
  });

  it('retired enabled / claude.enabled keys are silently ignored, whatever their value', () => {
    for (const legacy of [
      { enabled: true, claude: { enabled: true } },
      { enabled: false, claude: { enabled: false } },
      { enabled: 'yes', claude: { enabled: 'yes' } },
      { enabled: false, claude: 'yes' },
    ]) {
      const out = parseBusDelivery({ ...legacy, opencode: { endpoint_pins: ['http://127.0.0.1:4096'] } });
      assert.deepEqual(out, { opencode: { endpoint_pins: ['http://127.0.0.1:4096'] } });
      assert.equal('enabled' in out, false);
      assert.equal('claude' in out, false);
    }
    assert.deepEqual(warns, [], 'old configs parse with no warning');
  });

  it('non-array endpoint_pins warns and drops the field', () => {
    const out = parseBusDelivery({ opencode: { endpoint_pins: 'http://127.0.0.1:4096' } });
    assert.equal(out.opencode, undefined, 'a non-array pins value drops the whole field');
    assert.equal(warns.length, 1);
    assert.match(warns[0], /endpoint_pins/);
  });

  it('non-string endpoint_pins entries warn and drop the bad entries only', () => {
    const out = parseBusDelivery({
      opencode: { endpoint_pins: ['http://127.0.0.1:4096', 42, null] },
    });
    assert.deepEqual(out.opencode?.endpoint_pins, ['http://127.0.0.1:4096'], 'the string pin survives');
    assert.equal(warns.length, 1, 'one warn for the dropped entries');
    assert.match(warns[0], /entries must be strings/);
  });

  it('a non-loopback pin is RETAINED in config (refusal lives at delivery time — §4.5/§4.6 split)', () => {
    const out = parseBusDelivery({
      opencode: { endpoint_pins: ['http://192.168.1.5:4096'] },
    });
    assert.deepEqual(out.opencode?.endpoint_pins, ['http://192.168.1.5:4096'],
      'parse never validates reachability; loopbackOnly gates at resolveOpencodeEndpoints');
    assert.deepEqual(warns, [], 'and it does not even warn at parse time');
  });
});

describe('bus_delivery is WIRED into the real config load', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(tempDir);
    delete process.env.PA_HOME;
  });

  it('a seeded config.yaml block survives loadConfig', async () => {
    await createTempConfig(tempDir, [
      { name: 'claude', command: 'claude', args: ['-p'], check: 'claude --version' },
    ], {
      bus_delivery: { opencode: { endpoint_pins: ['http://127.0.0.1:4096'] } },
    });
    const cfg = await loadConfig();
    assert.ok(cfg.bus_delivery,
      'a parseBusDelivery that is defined but never merged into the load fails HERE, not in a type test');
    assert.deepEqual(cfg.bus_delivery?.opencode?.endpoint_pins, ['http://127.0.0.1:4096'],
      'the pin survives the real load');
  });

  it('an absent block loads to an absent bus_delivery', async () => {
    await createTempConfig(tempDir, [
      { name: 'claude', command: 'claude', args: ['-p'], check: 'claude --version' },
    ]);
    const cfg = await loadConfig();
    assert.equal(cfg.bus_delivery?.opencode, undefined, 'absent block carries no pins');
  });

  it('an old config with enabled: false loads with no enabled field', async () => {
    await createTempConfig(tempDir, [
      { name: 'claude', command: 'claude', args: ['-p'], check: 'claude --version' },
    ], {
      bus_delivery: { enabled: false, claude: { enabled: false } },
    });
    const cfg = await loadConfig();
    assert.equal('enabled' in (cfg.bus_delivery ?? {}), false);
    assert.equal('claude' in (cfg.bus_delivery ?? {}), false);
  });
});
