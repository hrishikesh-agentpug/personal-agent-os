import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { weakEtag, ifNoneMatchHits, conditionalJson } from '../conditional-get.js';
import { loadConfig } from '../config.js';

describe('conditional-get: weakEtag', () => {
  it('U1 matches /^W\\/"[0-9a-f]{32}"$/, is deterministic, differs for different payloads', () => {
    const etag = weakEtag('hello');
    assert.match(etag, /^W\/"[0-9a-f]{32}"$/);
    assert.equal(weakEtag('hello'), etag);
    assert.notEqual(weakEtag('world'), etag);
  });
});

describe('conditional-get: ifNoneMatchHits', () => {
  it('U2 truth table', () => {
    const etag = weakEtag('body');
    const ours = etag.replace(/^W\//, '');
    assert.equal(ifNoneMatchHits(undefined, etag), false);
    assert.equal(ifNoneMatchHits('', etag), false);
    assert.equal(ifNoneMatchHits(ours, etag), true);
    // the weak tag itself
    assert.equal(ifNoneMatchHits(etag, etag), true);
    // 'W/"x", ' + tag
    assert.equal(ifNoneMatchHits(`W/"x", ${etag}`, etag), true);
    // ' * '
    assert.equal(ifNoneMatchHits(' * ', etag), true);
    // ['W/"x"', tag]
    assert.equal(ifNoneMatchHits(['W/"x"', etag], etag), true);
    // 'W/"other"'
    assert.equal(ifNoneMatchHits('W/"other"', etag), false);
  });
});

describe('conditional-get: conditionalJson', () => {
  it('U3 no header -> 200 with payload; matching header -> 304 empty payload', () => {
    const body = { ok: true, data: 'hello' };
    const result = conditionalJson(body, undefined);
    assert.equal(result.status, 200);
    assert.equal(result.payload, JSON.stringify(body));
    assert.match(result.etag, /^W\/"[0-9a-f]{32}"$/);

    const match = conditionalJson(body, result.etag);
    assert.equal(match.status, 304);
    assert.equal(match.payload, '');
    assert.equal(match.etag, result.etag);
  });
});

describe('conditional-get: loadConfig conditional_get (U4)', () => {
  it('key absent -> true; false -> false; off -> false; garbage -> true', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-conditional-get-'));
    const cfgPath = join(dir, 'config.yaml');
    try {
      // key absent
      writeFileSync(
        cfgPath,
        'voice_inbox:\n  inbox_topic: "-1001234567890_1040"\n',
        'utf8',
      );
      assert.equal(loadConfig(cfgPath, {}).conditionalGet, true);

      // false
      writeFileSync(
        cfgPath,
        'voice_inbox:\n  inbox_topic: "-1001234567890_1040"\n  conditional_get: false\n',
        'utf8',
      );
      assert.equal(loadConfig(cfgPath, {}).conditionalGet, false);

      // "off"
      writeFileSync(
        cfgPath,
        'voice_inbox:\n  inbox_topic: "-1001234567890_1040"\n  conditional_get: off\n',
        'utf8',
      );
      assert.equal(loadConfig(cfgPath, {}).conditionalGet, false);

      // "garbage"
      writeFileSync(
        cfgPath,
        'voice_inbox:\n  inbox_topic: "-1001234567890_1040"\n  conditional_get: garbage\n',
        'utf8',
      );
      assert.equal(loadConfig(cfgPath, {}).conditionalGet, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
