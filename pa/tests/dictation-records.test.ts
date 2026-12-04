import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sep } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  DICTATION_RECORD_KEYS,
  DICTATION_STATES,
  claimDictation,
  completeDictation,
  dictationAudioPath,
  dictationRecordPath,
  dictationRoot,
  readDictationRecord,
  scanPendingDictations,
  type DictationRecord,
  type DictationState,
} from '../src/lib/dictation-records.js';

// dictation-bubble WP-2 (2026-11-02). These cases pin the D1 record contract
// at the pa seam: the T-PIN literals against THIS source (the vi side pins the
// identical literals against its own src/dictation-store.ts, so editing one
// side turns one suite red), pending-only oldest-first scanning, corrupt-record
// skip, the claim-is-the-flip race, terminal writes and the atomic (temp+rename)
// writer. Every timestamp is relative to Date.now() — never a pinned absolute.

const D1_KEYS_LITERAL = ["v","id","tenant_id","state","created_at","updated_at","audio_ext","duration_ms","target_app","text","error"];
const D1_STATES_LITERAL = ["pending","transcribing","done","failed"];

let tempDir: string;
let root: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  root = dictationRoot();
  mkdirSync(root, { recursive: true });
});

afterEach(async () => {
  await cleanup(tempDir);
});

function writeFixture(
  id: string,
  overrides: Partial<DictationRecord> = {},
  opts: { writeAudio?: boolean } = {}
): DictationRecord {
  const base = Date.now() - 60_000;
  const rec: DictationRecord = {
    v: 1,
    id,
    tenant_id: 'tenant-1',
    state: 'pending',
    created_at: new Date(base).toISOString(),
    updated_at: new Date(base).toISOString(),
    audio_ext: '.m4a',
    duration_ms: null,
    target_app: null,
    text: null,
    error: null,
    ...overrides,
  };
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  // Key ORDER is the contract: serialize in the pinned D1 order by
  // construction, then assert it, so a fixture can never drift from the
  // server's writer shape without failing here first.
  const body = JSON.stringify({
    v: rec.v,
    id: rec.id,
    tenant_id: rec.tenant_id,
    state: rec.state,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
    audio_ext: rec.audio_ext,
    duration_ms: rec.duration_ms,
    target_app: rec.target_app,
    text: rec.text,
    error: rec.error,
  });
  writeFileSync(dictationRecordPath(root, id), `${body}\n`);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(dictationRecordPath(root, id), 'utf8'))), D1_KEYS_LITERAL);
  if (opts.writeAudio !== false) writeFileSync(dictationAudioPath(root, id, rec.audio_ext), Buffer.alloc(32, 7));
  return rec;
}

function rawWrite(id: string, body: string): void {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'record.json'), body);
}

function tmpLeftovers(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.tmp'));
  } catch {
    return [];
  }
}

describe('dictation-records: D1 contract (T-PIN)', () => {
  it('pins the record key order and state words in BOTH the runtime exports and the source', () => {
    assert.deepEqual([...DICTATION_RECORD_KEYS], D1_KEYS_LITERAL);
    assert.deepEqual([...DICTATION_STATES], D1_STATES_LITERAL);
    // The source literal is what the vi suite's twin reads — the runtime
    // export alone would let a reorder-with-equivalent-array slip through.
    // __dirname is pa/dist/tests after build; two ups land on pa/.
    const src = readFileSync(join(__dirname, '..', '..', 'src', 'lib', 'dictation-records.ts'), 'utf8');
    assert.ok(
      src.includes('["v","id","tenant_id","state","created_at","updated_at","audio_ext","duration_ms","target_app","text","error"]'),
      'the DICTATION_RECORD_KEYS literal must appear verbatim in the source'
    );
    assert.ok(
      src.includes('["pending","transcribing","done","failed"]'),
      'the DICTATION_STATES literal must appear verbatim in the source'
    );
  });
});

describe('dictation-records: scanPendingDictations', () => {
  it('returns pending records only, oldest created_at first', () => {
    const now = Date.now();
    writeFixture('dic-aaaaaaaaaaaa', { created_at: new Date(now - 10_000).toISOString() });
    writeFixture('dic-bbbbbbbbbbbb', { created_at: new Date(now - 50_000).toISOString() });
    writeFixture('dic-cccccccccccc', { created_at: new Date(now - 30_000).toISOString() });
    writeFixture('dic-dddddddddddd', { state: 'transcribing' });
    writeFixture('dic-eeeeeeeeeeee', { state: 'done', text: 'hello', updated_at: new Date(now).toISOString() });
    writeFixture('dic-ffffffffffff', { state: 'failed', error: 'boom', updated_at: new Date(now).toISOString() });

    const pending = scanPendingDictations(root, 50);
    assert.deepEqual(
      pending.map((p) => p.id),
      ['dic-bbbbbbbbbbbb', 'dic-cccccccccccc', 'dic-aaaaaaaaaaaa']
    );
    assert.equal(pending[0].audio_ext, '.m4a', 'the candidate carries the clip extension the drain needs');
  });

  it('honours the candidate limit after ordering', () => {
    const now = Date.now();
    writeFixture('dic-aaaaaaaaaaaa', { created_at: new Date(now - 10_000).toISOString() });
    writeFixture('dic-bbbbbbbbbbbb', { created_at: new Date(now - 50_000).toISOString() });
    assert.deepEqual(
      scanPendingDictations(root, 1).map((p) => p.id),
      ['dic-bbbbbbbbbbbb'],
      'the oldest record wins the single slot'
    );
  });

  it('skips a corrupt record and a wrong-shape record, and still returns the healthy ones', () => {
    writeFixture('dic-aaaaaaaaaaaa');
    rawWrite('dic-bbbbbbbbbbbb', '{ this is not json');
    // Missing `v` — the wrong-shape case a hand-rolled writer would produce.
    rawWrite(
      'dic-cccccccccccc',
      JSON.stringify({
        id: 'dic-cccccccccccc',
        tenant_id: 't',
        state: 'pending',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        audio_ext: '.m4a',
        duration_ms: null,
        text: null,
        error: null,
      })
    );

    const pending = scanPendingDictations(root, 50);
    assert.deepEqual(
      pending.map((p) => p.id),
      ['dic-aaaaaaaaaaaa'],
      'only the well-formed pending record is a candidate — one bad file never crashes the tick'
    );
  });

  it('an absent dictation dir is silently empty (dictation is optional)', () => {
    assert.deepEqual(scanPendingDictations(join(tempDir, 'voice-inbox', 'nope'), 50), []);
  });
});

describe('dictation-records: claim / complete', () => {
  it('the claim IS the pending -> transcribing flip, and a second claim loses the race', () => {
    writeFixture('dic-aaaaaaaaaaaa');
    assert.equal(claimDictation(root, 'dic-aaaaaaaaaaaa'), true);
    const after = readDictationRecord(root, 'dic-aaaaaaaaaaaa');
    assert.equal(after?.state, 'transcribing');
    assert.equal(claimDictation(root, 'dic-aaaaaaaaaaaa'), false, 'the state already moved');
  });

  it('complete writes done + text and failed + error, and a terminal record is final', () => {
    writeFixture('dic-aaaaaaaaaaaa');
    assert.equal(claimDictation(root, 'dic-aaaaaaaaaaaa'), true);
    assert.equal(completeDictation(root, 'dic-aaaaaaaaaaaa', { text: 'hello there' }), true);
    const done = readDictationRecord(root, 'dic-aaaaaaaaaaaa');
    assert.equal(done?.state, 'done');
    assert.equal(done?.text, 'hello there');
    assert.equal(done?.error, null);
    assert.equal(completeDictation(root, 'dic-aaaaaaaaaaaa', { error: 'too late' }), false, 'done is terminal');

    // failed is legal straight from pending (the drain may fail before a flip).
    writeFixture('dic-bbbbbbbbbbbb');
    assert.equal(completeDictation(root, 'dic-bbbbbbbbbbbb', { error: 'the recording file is missing on the server' }), true);
    const failed = readDictationRecord(root, 'dic-bbbbbbbbbbbb');
    assert.equal(failed?.state, 'failed');
    assert.equal(failed?.text, null);
    assert.equal(failed?.error, 'the recording file is missing on the server');
    assert.equal(completeDictation(root, 'dic-bbbbbbbbbbbb', { text: 'nope' }), false, 'failed is terminal');
  });

  it('claim and complete refuse a wrong-shape record (fail closed, nothing written)', () => {
    rawWrite('dic-cccccccccccc', JSON.stringify({ id: 'dic-cccccccccccc', state: 'pending' }));
    const before = readFileSync(join(root, 'dic-cccccccccccc', 'record.json'), 'utf8');
    assert.equal(claimDictation(root, 'dic-cccccccccccc'), false);
    assert.equal(completeDictation(root, 'dic-cccccccccccc', { text: 'x' }), false);
    assert.equal(readFileSync(join(root, 'dic-cccccccccccc', 'record.json'), 'utf8'), before);
  });

  it('an OLD-shaped record without target_app still reads, as null (2026-11-06 contract extension)', () => {
    // Records minted before the target_app key existed must never become unreadable.
    const id = 'dic-aaaaaaaaaaaa';
    rawWrite(
      id,
      JSON.stringify({
        v: 1,
        id,
        tenant_id: 'tenant-1',
        state: 'pending',
        created_at: new Date(Date.now() - 60_000).toISOString(),
        updated_at: new Date(Date.now() - 60_000).toISOString(),
        audio_ext: '.m4a',
        duration_ms: null,
        text: null,
        error: null,
      })
    );
    writeFileSync(dictationAudioPath(root, id, '.m4a'), Buffer.alloc(32, 7));
    const rec = readDictationRecord(root, id);
    assert.equal(rec?.state, 'pending');
    assert.equal(rec?.target_app, null, 'the missing key reads as null, never undefined/throw');
    const pending = scanPendingDictations(root, 50);
    assert.deepEqual(pending.map((p) => p.id), [id]);
    assert.equal(pending[0].target_app, null, 'the drain candidate carries null for a legacy record');
  });
});

describe('dictation-records: atomic writes', () => {
  it('writes temp+rename only: no .tmp stray survives a claim or a completion, and the key order is byte-stable', () => {
    writeFixture('dic-aaaaaaaaaaaa');
    const dir = join(root, 'dic-aaaaaaaaaaaa');
    assert.deepEqual(tmpLeftovers(dir), []);

    assert.equal(claimDictation(root, 'dic-aaaaaaaaaaaa'), true);
    assert.deepEqual(tmpLeftovers(dir), [], 'the rename consumed the temp sibling');
    assert.deepEqual(
      Object.keys(JSON.parse(readFileSync(dictationRecordPath(root, 'dic-aaaaaaaaaaaa'), 'utf8'))),
      D1_KEYS_LITERAL
    );

    assert.equal(completeDictation(root, 'dic-aaaaaaaaaaaa', { text: 'ok' }), true);
    assert.deepEqual(tmpLeftovers(dir), []);
    const onDisk = readFileSync(dictationRecordPath(root, 'dic-aaaaaaaaaaaa'), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(onDisk)), D1_KEYS_LITERAL);
    assert.ok(onDisk.endsWith('\n'), 'the record file ends with a newline, like the server writer');
  });

  it('a crashed mid-write temp sibling is invisible to the reader (never a partial record)', () => {
    writeFixture('dic-aaaaaaaaaaaa');
    // The reader only ever opens record.json; an interrupted write leaves the
    // temp sibling behind and NOTHING else, so the last good record survives.
    writeFileSync(join(root, 'dic-aaaaaaaaaaaa', `record.json.abc-123.tmp`), '{"v":1,"id":"trunca');
    const rec = readDictationRecord(root, 'dic-aaaaaaaaaaaa');
    assert.equal(rec?.state, 'pending');
    assert.deepEqual(
      scanPendingDictations(root, 50).map((p) => p.id),
      ['dic-aaaaaaaaaaaa']
    );
  });

  it('an unreadable record dir is skipped without throwing', () => {
    writeFixture('dic-aaaaaaaaaaaa');
    mkdirSync(join(root, 'dic-bbbbbbbbbbbb'), { recursive: true }); // dir with no record.json
    assert.deepEqual(
      scanPendingDictations(root, 50).map((p) => p.id),
      ['dic-aaaaaaaaaaaa']
    );
    assert.equal(existsSync(join(root, 'dic-bbbbbbbbbbbb')), true, 'the scan never deletes anything');
  });

  it('target_app survives claim + completion and keeps its pinned key position (2026-11-06)', () => {
    writeFixture('dic-aaaaaaaaaaaa', { target_app: 'com.whatsapp' });
    const before = readDictationRecord(root, 'dic-aaaaaaaaaaaa');
    assert.equal(before?.target_app, 'com.whatsapp');
    assert.equal(claimDictation(root, 'dic-aaaaaaaaaaaa'), true);
    assert.equal(readDictationRecord(root, 'dic-aaaaaaaaaaaa')?.target_app, 'com.whatsapp');
    assert.equal(completeDictation(root, 'dic-aaaaaaaaaaaa', { text: 'hi' }), true);
    const onDisk = readFileSync(dictationRecordPath(root, 'dic-aaaaaaaaaaaa'), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(onDisk)), D1_KEYS_LITERAL);
    assert.equal(JSON.parse(onDisk).target_app, 'com.whatsapp');
  });
});

describe('dictation-records: state vocabulary', () => {
  it('every state word is one of the four pinned words, and v is 1', () => {
    const states: DictationState[] = ['pending', 'transcribing', 'done', 'failed'];
    assert.deepEqual(states, [...DICTATION_STATES]);
    const rec = writeFixture('dic-aaaaaaaaaaaa');
    assert.equal(rec.v, 1);
    assert.ok((DICTATION_STATES as readonly string[]).includes(rec.state));
  });
});
 
describe('dictation-records: root path', () => {
  it('dictationRoot ends with files/dictation', () => {
    const root = dictationRoot();
    const parts = root.split(sep);
    assert.strictEqual(parts[parts.length - 2], 'files', 'second-last segment should be "files"');
    assert.strictEqual(parts[parts.length - 1], 'dictation', 'last segment should be "dictation"');
  });
});

describe('dictation-records: stripDictationDeliveryPrefix (2026-11-04)', () => {
  it('strips the phone-build message prefix', () => {
    const { stripDictationDeliveryPrefix } = require('../src/lib/dictation-records.js');
    assert.equal(stripDictationDeliveryPrefix('messageTesting if it works'), 'Testing if it works');
    assert.equal(stripDictationDeliveryPrefix('MESSAGE hello world'), 'hello world');
    assert.equal(stripDictationDeliveryPrefix('  message hello world'), 'hello world');
    assert.equal(stripDictationDeliveryPrefix('message, please call back'), 'please call back');
    assert.equal(stripDictationDeliveryPrefix('messages from today'), 'messages from today');
    assert.equal(stripDictationDeliveryPrefix('messagehello'), 'messagehello');
    assert.equal(stripDictationDeliveryPrefix('message'), 'message');
    assert.equal(stripDictationDeliveryPrefix('plain text'), 'plain text');
  });
});
