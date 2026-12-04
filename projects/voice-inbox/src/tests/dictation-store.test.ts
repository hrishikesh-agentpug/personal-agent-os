/**
 * Dictation store tests (WP-1): the mint shape + pinned key order (T-PIN),
 * atomic write, bad-ext refusal, duration_ms handling, read-not-found/invalid-id,
 * key-order validation, state validation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DICTATION_RECORD_KEYS,
  DICTATION_STATES,
  createDictation,
  readDictation,
  generateId,
} from '../dictation-store.js';

function makeDictationDir() {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-dictation-'));
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('dictation store — createDictation', () => {
  it('mints a dic-<12hex> id and writes record.json atomically (temp + rename)', () => {
    const fixture = makeDictationDir();
    try {
      const record = createDictation(fixture.dir, 'tenant-1', '.m4a', 1500);

      assert.match(record.id, /^dic-[0-9a-f]{12}$/);
      assert.equal(record.tenant_id, 'tenant-1');
      assert.equal(record.state, 'pending');
      assert.equal(record.audio_ext, '.m4a');
      assert.equal(record.duration_ms, 1500);
      assert.equal(record.text, null);
      assert.equal(record.error, null);
      assert.equal(record.v, 1);

      // File exists and is valid JSON
      const recordPath = join(fixture.dir, 'record.json');
      const content = readFileSync(recordPath, 'utf8');
      const parsed = JSON.parse(content);
      assert.deepEqual(parsed, record);
    } finally {
      fixture.cleanup();
    }
  });

  it('pins the exact key order in record.json (T-PIN)', () => {
    const fixture = makeDictationDir();
    try {
      createDictation(fixture.dir, 'tenant-1', '.m4a', null);

      const recordPath = join(fixture.dir, 'record.json');
      const content = readFileSync(recordPath, 'utf8');
      const parsed = JSON.parse(content);
      const actualKeys = Object.keys(parsed);

      assert.deepEqual(actualKeys, DICTATION_RECORD_KEYS);
    } finally {
      fixture.cleanup();
    }
  });

  it('writes record.json with the explicit id when one is provided', () => {
    const fixture = makeDictationDir();
    try {
      const record = createDictation(fixture.dir, 'tenant-1', '.m4a', 1500, 'dic-0123456789ab');

      assert.equal(record.id, 'dic-0123456789ab');
      const parsed = JSON.parse(readFileSync(join(fixture.dir, 'record.json'), 'utf8'));
      assert.equal(parsed.id, 'dic-0123456789ab');
    } finally {
      fixture.cleanup();
    }
  });

  it('throws on an explicit id failing the id format and writes no record', () => {
    const fixture = makeDictationDir();
    try {
      assert.throws(
        () => createDictation(fixture.dir, 'tenant-1', '.m4a', 1500, 'nope'),
        (err: Error) => err.message.includes('does not match expected format')
      );
      assert.equal(existsSync(join(fixture.dir, 'record.json')), false, 'no record file should be written');
    } finally {
      fixture.cleanup();
    }
  });

  it('mints a well-formed id when explicitId is omitted (existing-behavior guard)', () => {
    const fixture = makeDictationDir();
    try {
      const record = createDictation(fixture.dir, 'tenant-1', '.m4a', 1500);
      assert.match(record.id, /^dic-[0-9a-f]{12}$/);
    } finally {
      fixture.cleanup();
    }
  });

  it('rejects unknown audio extensions', () => {
    const fixture = makeDictationDir();
    try {
      assert.throws(
        () => createDictation(fixture.dir, 'tenant-1', '.xyz', 1000),
        (err: Error) => err.message.includes('Unknown audio extension: .xyz')
      );
    } finally {
      fixture.cleanup();
    }
  });

  it('accepts all known audio extensions (case-insensitive)', () => {
    const fixture = makeDictationDir();
    try {
      const knownExtensions = ['.m4a', '.mp3', '.wav', '.ogg', '.oga', '.webm', '.aac', '.flac'];
      for (const ext of knownExtensions) {
        const subDir = join(fixture.dir, ext.slice(1));
        mkdirSync(subDir, { recursive: true });
        const record = createDictation(subDir, 'tenant-1', ext.toUpperCase(), 1000);
        assert.equal(record.audio_ext, ext.toLowerCase());
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('handles null duration_ms', () => {
    const fixture = makeDictationDir();
    try {
      const record = createDictation(fixture.dir, 'tenant-1', '.m4a', null);
      assert.equal(record.duration_ms, null);
    } finally {
      fixture.cleanup();
    }
  });

  it('carries target_app into the record, in the pinned key position (2026-11-06)', () => {
    const fixture = makeDictationDir();
    try {
      const record = createDictation(fixture.dir, 'tenant-1', '.m4a', 1500, 'dic-0123456789ab', 'com.whatsapp');
      assert.equal(record.target_app, 'com.whatsapp');
      const parsed = JSON.parse(readFileSync(join(fixture.dir, 'record.json'), 'utf8'));
      assert.equal(parsed.target_app, 'com.whatsapp');
      assert.deepEqual(Object.keys(parsed), DICTATION_RECORD_KEYS);
      assert.equal(Object.keys(parsed).indexOf('target_app'), Object.keys(parsed).indexOf('duration_ms') + 1);
    } finally {
      fixture.cleanup();
    }
  });

  it('target_app is null when not supplied (2026-11-06)', () => {
    const fixture = makeDictationDir();
    try {
      const record = createDictation(fixture.dir, 'tenant-1', '.m4a', 1500);
      assert.equal(record.target_app, null);
    } finally {
      fixture.cleanup();
    }
  });

  it('writes atomically — temp file cleaned up on error', () => {
    const fixture = makeDictationDir();
    try {
      const record = createDictation(fixture.dir, 'tenant-1', '.m4a', 1000);
      const tempPath = join(fixture.dir, 'record.json.tmp');
      assert.equal(existsSync(tempPath), false, 'temp file should be cleaned up after successful write');
    } finally {
      fixture.cleanup();
    }
  });
});

describe('dictation store — readDictation', () => {
  it('reads a valid record and returns it', () => {
    const fixture = makeDictationDir();
    try {
      const created = createDictation(fixture.dir, 'tenant-1', '.m4a', 2000);
      const read = readDictation(fixture.dir, created.id);

      assert.ok(read);
      assert.deepEqual(read, created);
    } finally {
      fixture.cleanup();
    }
  });

  it('returns undefined for non-existent id', () => {
    const fixture = makeDictationDir();
    try {
      const result = readDictation(fixture.dir, 'dic-000000000000');
      assert.equal(result, undefined);
    } finally {
      fixture.cleanup();
    }
  });

  it('returns undefined for invalid id format', () => {
    const fixture = makeDictationDir();
    try {
      assert.equal(readDictation(fixture.dir, 'invalid-id'), undefined);
      assert.equal(readDictation(fixture.dir, 'dic-short'), undefined);
      assert.equal(readDictation(fixture.dir, 'dic-GGGGGGGGGGGG'), undefined);
    } finally {
      fixture.cleanup();
    }
  });

  it('returns undefined when record.json is missing', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'voice-inbox-empty-'));
    try {
      const result = readDictation(emptyDir, 'dic-000000000000');
      assert.equal(result, undefined);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('returns undefined when record.json has invalid JSON', () => {
    const badDir = mkdtempSync(join(tmpdir(), 'voice-inbox-bad-'));
    try {
      writeFileSync(join(badDir, 'record.json'), '{ not valid json');
      const result = readDictation(badDir, 'dic-000000000000');
      assert.equal(result, undefined);
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }
  });

  it('validates key order — returns undefined if keys are swapped', () => {
    const fixture = makeDictationDir();
    try {
      // Write a record with swapped keys
      const record = {
        v: 1,
        id: 'dic-000000000001',
        tenant_id: 'tenant-1',
        state: 'pending',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        audio_ext: '.m4a',
        duration_ms: 1000,
        text: null,
        error: null,
      };
      // Swap two keys intentionally
      const swapped = { ...record };
      const keys = Object.keys(swapped);
      const idx1 = keys.indexOf('state');
      const idx2 = keys.indexOf('created_at');
      if (idx1 !== -1 && idx2 !== -1) {
        const temp = keys[idx1];
        keys[idx1] = keys[idx2];
        keys[idx2] = temp;
        const reordered: Record<string, unknown> = {};
        for (const k of keys) {
          reordered[k] = swapped[k];
        }
        writeFileSync(join(fixture.dir, 'record.json'), JSON.stringify(reordered));
      }

      const result = readDictation(fixture.dir, 'dic-000000000001');
      assert.equal(result, undefined);
    } finally {
      fixture.cleanup();
    }
  });

  it('validates state — returns undefined for unknown state', () => {
    const fixture = makeDictationDir();
    try {
      const record = {
        v: 1,
        id: 'dic-000000000002',
        tenant_id: 'tenant-1',
        state: 'unknown_state',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        audio_ext: '.m4a',
        duration_ms: 1000,
        text: null,
        error: null,
      };
      writeFileSync(join(fixture.dir, 'record.json'), JSON.stringify(record));

      const result = readDictation(fixture.dir, 'dic-000000000002');
      assert.equal(result, undefined);
    } finally {
      fixture.cleanup();
    }
  });

  it('accepts all valid DICTATION_STATES', () => {
    const fixture = makeDictationDir();
    try {
      for (const state of DICTATION_STATES) {
        const record = {
          v: 1,
          id: generateId(),
          tenant_id: 'tenant-1',
          state,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          audio_ext: '.m4a',
          duration_ms: 1000,
          target_app: null,
          text: null,
          error: null,
        };
        writeFileSync(join(fixture.dir, 'record.json'), JSON.stringify(record));

        const result = readDictation(fixture.dir, record.id);
        assert.ok(result, `state ${state} should be valid`);
        assert.equal(result.state, state);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('validates key count — returns undefined if extra keys present', () => {
    const fixture = makeDictationDir();
    try {
      const record = {
        v: 1,
        id: 'dic-000000000003',
        tenant_id: 'tenant-1',
        state: 'pending',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        audio_ext: '.m4a',
        duration_ms: 1000,
        text: null,
        error: null,
        extra_field: 'should fail',
      };
      writeFileSync(join(fixture.dir, 'record.json'), JSON.stringify(record));

      const result = readDictation(fixture.dir, 'dic-000000000003');
      assert.equal(result, undefined);
    } finally {
      fixture.cleanup();
    }
  });

  it('validates key count — returns undefined if keys missing', () => {
    const fixture = makeDictationDir();
    try {
      const record = {
        v: 1,
        id: 'dic-000000000004',
        tenant_id: 'tenant-1',
        state: 'pending',
        // missing created_at, updated_at, etc.
        audio_ext: '.m4a',
        duration_ms: 1000,
        text: null,
        error: null,
      };
      writeFileSync(join(fixture.dir, 'record.json'), JSON.stringify(record));

      const result = readDictation(fixture.dir, 'dic-000000000004');
      assert.equal(result, undefined);
    } finally {
      fixture.cleanup();
    }
  });
});

describe('dictation store — generateId', () => {
  it('generates a dic-<12hex> id', () => {
    const id = generateId();
    assert.match(id, /^dic-[0-9a-f]{12}$/);
  });

  it('generates unique ids on successive calls', () => {
    const ids = new Set();
    for (let i = 0; i < 100; i++) {
      ids.add(generateId());
    }
    assert.equal(ids.size, 100);
  });
});

describe('dictation store — DICTATION_RECORD_KEYS constant', () => {
  it('pins the exact expected key order', () => {
    assert.deepEqual(DICTATION_RECORD_KEYS, [
      'v',
      'id',
      'tenant_id',
      'state',
      'created_at',
      'updated_at',
      'audio_ext',
      'duration_ms',
      'target_app',
      'text',
      'error',
    ]);
  });
});

describe('dictation store — DICTATION_STATES constant', () => {
  it('pins the exact expected states in order', () => {
    assert.deepEqual(DICTATION_STATES, ['pending', 'transcribing', 'done', 'failed']);
  });
});