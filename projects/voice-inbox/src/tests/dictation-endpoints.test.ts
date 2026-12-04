/**
 * Dictation endpoints tests (WP-1): multipart POST → 200 {id} + audio file on disk,
 * unknown-extension 400, tenant-gate (foreign tenant gets the same 404 as an unknown id),
 * full-record GET. Temp PA_HOME isolation stays.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import type { SystemStatus } from '../system-status.js';
import {
  openLedger,
  upsertTenant,
  tenantIdForTelegramUser,
} from '../ledger.js';
import { createSession } from '../identity.js';

// Session tokens are JWTs — pin the signing secret (get-or-create would
// otherwise write the real ~/.pa/voice-inbox/jwt-secret).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-dictation';

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  config: VoiceInboxConfig;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  tenantA: string;
  tenantB: string;
  authA: string;
  authB: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-dictation-ep-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));

  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify({
      '0': {
        0: { name: 'Inbox', description: '', kind: 'ops' },
      },
    }),
    'utf8'
  );

  const tenantA = tenantIdForTelegramUser(111);
  const tenantB = tenantIdForTelegramUser(222);
  upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
  upsertTenant(db, { telegramUserId: 222, telegramChatId: -100222, displayName: 'Tenant B' });

  const { token: tokenA } = createSession(db, tenantA, 168);
  const { token: tokenB } = createSession(db, tenantB, 168);

  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };

  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    // Test seams
    systemStatusFn: async (): Promise<SystemStatus> => ({
      generated_at: Date.now(),
      threads: { running_count: 0, queued_count: 0, running: [], queued: [], by_status: {}, active_topic_count: 0, total_topic_count: 0 },
      workers: { processes: [], alive_count: 0, slot_used: 0, slot_ceiling: 0, slot_ceiling_derived: false },
      health: { catchup_pid: null, catchup_alive: false },
      system: { cpu_percent: 0, cpu_count: null, mem_total: 0, mem_used: 0, mem_percent: 0, disks: {}, boot_time: 0, uptime_secs: 0 },
      assistant_mem_bytes: 0,
      pa_dir_size: { bytes: 0, files: 0, computed_at: 0 },
    }),
    systemSurfaceFn: async () => ({ ok: true, attention: [], activity: [] }),
    kbRoots: { topicsDir: '', domainsDir: '' },
    commandSpawnFn: undefined,
    doctorSpawnFn: undefined,
    doctorCardSpawnFn: undefined,
    clientLogAppend: async () => {},
    pairGateFn: () => false,
    mintPairFn: undefined,
  };

  return {
    dir,
    db,
    config,
    deps,
    handle: createRouter(deps),
    tenantA,
    tenantB,
    authA: `Bearer ${tokenA}`,
    authB: `Bearer ${tokenB}`,
    cleanup: () => {
      try { db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeMultipartBody(parts: Array<{ name: string; filename?: string; data: Buffer; contentType?: string }>, boundary: string): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    const disposition = `form-data; name="${part.name}"${part.filename ? `; filename="${part.filename}"` : ''}`;
    chunks.push(Buffer.from(`Content-Disposition: ${disposition}\r\n`));
    if (part.contentType) {
      chunks.push(Buffer.from(`Content-Type: ${part.contentType}\r\n`));
    }
    chunks.push(Buffer.from('\r\n'));
    chunks.push(part.data);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

describe('dictation endpoints — POST /api/v1/dictations', () => {
  it('accepts multipart audio upload and returns 200 with id', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-123';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 200);
      const result = response.body as { id: string };
      assert.match(result.id, /^dic-[0-9a-f]{12}$/);
    } finally {
      fx.cleanup();
    }
  });

  function findDictationDir(filesDir: string, dictationId: string): string | null {
    const dictationRoot = join(filesDir, 'dictation');
    try {
      const entries = readdirSync(dictationRoot);
      for (const entry of entries) {
        const recordPath = join(dictationRoot, entry, 'record.json');
        if (existsSync(recordPath)) {
          const record = JSON.parse(readFileSync(recordPath, 'utf8'));
          if (record.id === dictationId) {
            return join(dictationRoot, entry);
          }
        }
      }
    } catch {
      // directory doesn't exist
    }
    return null;
  }

  it('writes audio file to files/dictation/<id>/audio.<ext>', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-456';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 200);
      const result = response.body as { id: string };
      const dictationDir = findDictationDir(fx.deps.filesDir, result.id);
      assert.ok(dictationDir, 'dictation directory should exist for returned id');
      const entries = readdirSync(dictationDir);
      const audioFile = entries.find(f => /^audio\./i.test(f));
      assert.ok(audioFile, 'audio file should exist');
      assert.match(audioFile, /^audio\.m4a$/i);
      const written = readFileSync(join(dictationDir, audioFile));
      assert.deepEqual(written, audioData);
    } finally {
      fx.cleanup();
    }
  });

  it('writes record.json with correct tenant_id and state', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-789';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 200);
      const result = response.body as { id: string };
      const dictationDir = findDictationDir(fx.deps.filesDir, result.id);
      assert.ok(dictationDir, 'dictation directory should exist for returned id');
      const recordPath = join(dictationDir, 'record.json');
      const record = JSON.parse(readFileSync(recordPath, 'utf8'));
      assert.equal(record.tenant_id, fx.tenantA);
      assert.equal(record.state, 'pending');
      assert.equal(record.audio_ext, '.m4a');
    } finally {
      fx.cleanup();
    }
  });

  it('accepts duration_ms from query string', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-dur';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams('duration_ms=3000'),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 200);
      const result = response.body as { id: string };
      const dictationDir = findDictationDir(fx.deps.filesDir, result.id);
      assert.ok(dictationDir, 'dictation directory should exist for returned id');
      const recordPath = join(dictationDir, 'record.json');
      const record = JSON.parse(readFileSync(recordPath, 'utf8'));
      assert.equal(record.duration_ms, 3000);
    } finally {
      fx.cleanup();
    }
  });

  it('ignores invalid duration_ms (non-numeric)', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-dur2';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams('duration_ms=abc'),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 200);
      const result = response.body as { id: string };
      const dictationDir = findDictationDir(fx.deps.filesDir, result.id);
      assert.ok(dictationDir, 'dictation directory should exist for returned id');
      const recordPath = join(dictationDir, 'record.json');
      const record = JSON.parse(readFileSync(recordPath, 'utf8'));
      assert.equal(record.duration_ms, null);
    } finally {
      fx.cleanup();
    }
  });

  it('accepts target_app from the query string (2026-11-06)', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-target-app';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams('target_app=com.whatsapp'),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 200);
      const result = response.body as { id: string };
      const dictationDir = findDictationDir(fx.deps.filesDir, result.id);
      assert.ok(dictationDir, 'dictation directory should exist for returned id');
      const record = JSON.parse(readFileSync(join(dictationDir, 'record.json'), 'utf8'));
      assert.equal(record.target_app, 'com.whatsapp');
    } finally {
      fx.cleanup();
    }
  });

  it('drops an invalid target_app to null (2026-11-06)', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-target-app-bad';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams('target_app=../evil'),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 200);
      const result = response.body as { id: string };
      const dictationDir = findDictationDir(fx.deps.filesDir, result.id);
      assert.ok(dictationDir, 'dictation directory should exist for returned id');
      const record = JSON.parse(readFileSync(join(dictationDir, 'record.json'), 'utf8'));
      assert.equal(record.target_app, null, 'a value with path characters is rejected, not partially kept');
    } finally {
      fx.cleanup();
    }
  });

  it('rejects unknown audio extension with 400', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-ext';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.xyz', data: audioData, contentType: 'application/octet-stream' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 400);
      const result = response.body as { ok: false; error: string };
      assert.ok(result.error.includes('unknown audio extension'));
    } finally {
      fx.cleanup();
    }
  });

  it('rejects missing audio field with 400', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-noaudio';
      const body = makeMultipartBody([
        { name: 'other', filename: 'file.txt', data: Buffer.from('test'), contentType: 'text/plain' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 400);
      const result = response.body as { ok: false; error: string };
      assert.ok(result.error.includes('expected exactly one field named'));
    } finally {
      fx.cleanup();
    }
  });

  it('rejects multiple audio fields with 400', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-multiaudio';
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording1.m4a', data: Buffer.from('audio1'), contentType: 'audio/mp4' },
        { name: 'audio', filename: 'recording2.m4a', data: Buffer.from('audio2'), contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 400);
      const result = response.body as { ok: false; error: string };
      assert.ok(result.error.includes('expected exactly one field named'));
    } finally {
      fx.cleanup();
    }
  });

  it('rejects additional non-audio fields with 400', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-extra';
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: Buffer.from('audio'), contentType: 'audio/mp4' },
        { name: 'text', filename: 'note.txt', data: Buffer.from('note'), contentType: 'text/plain' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 400);
      const result = response.body as { ok: false; error: string };
      assert.ok(result.error.includes('unknown multipart field'));
    } finally {
      fx.cleanup();
    }
  });

  it('rejects files larger than 25MB with 413', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-large';
      const largeData = Buffer.alloc(26_000_000); // 26 MB
      const body = makeMultipartBody([
        { name: 'audio', filename: 'large.m4a', data: largeData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 413);
      const result = response.body as { ok: false; error: string };
      assert.equal(result.error, 'file too large');
    } finally {
      fx.cleanup();
    }
  });

  it('rejects non-multipart requests with 400', async () => {
    const fx = makeFixture();
    try {
      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': 'application/json',
        },
        body: Buffer.from('{}'),
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 400);
      const result = response.body as { ok: false; error: string };
      assert.equal(result.error, 'invalid multipart');
    } finally {
      fx.cleanup();
    }
  });

  it('rejects unauthenticated requests with 401', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-noauth';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const response = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 401);
      const result = response.body as { ok: false; error: string };
      assert.equal(result.error, 'unauthorized');
    } finally {
      fx.cleanup();
    }
  });

  it('accepts all known audio extensions', async () => {
    const fx = makeFixture();
    try {
      const knownExts = ['.m4a', '.mp3', '.wav', '.ogg', '.oga', '.webm', '.aac', '.flac'];
      for (const ext of knownExts) {
        const boundary = `test-boundary-${ext.slice(1)}`;
        const audioData = Buffer.from('fake audio content');
        const body = makeMultipartBody([
          { name: 'audio', filename: `recording${ext}`, data: audioData, contentType: 'audio/mp4' },
        ], boundary);

        const response = await fx.handle({
          method: 'POST',
          pathname: '/api/v1/dictations',
          query: new URLSearchParams(),
          headers: {
            'authorization': fx.authA,
            'content-type': `multipart/form-data; boundary=${boundary}`,
          },
          body,
          remoteAddress: '127.0.0.1',
        });

        assert.equal(response.status, 200, `extension ${ext} should be accepted`);
      }
    } finally {
      fx.cleanup();
    }
  });
});

describe('dictation endpoints — GET /api/v1/dictations/:id', () => {
  it('returns the full record for the owning tenant', async () => {
    const fx = makeFixture();
    try {
      // Create the record the way the POST endpoint does: directory named after
      // the id, explicitId passed through (GET reads files/dictation/<id>/record.json)
      const { createDictation, generateId } = await import('../dictation-store.js');
      const dictationId = generateId();
      const dictationDir = join(fx.deps.filesDir, 'dictation', dictationId);
      mkdirSync(dictationDir, { recursive: true });
      const createdRecord = createDictation(dictationDir, fx.tenantA, '.m4a', 1500, dictationId);
      assert.equal(createdRecord.id, dictationId);

      const response = await fx.handle({
        method: 'GET',
        pathname: `/api/v1/dictations/${dictationId}`,
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
        },
        body: Buffer.from(''),
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 200);
      const record = response.body as Record<string, unknown>;
      assert.equal(record.id, dictationId);
      assert.equal(record.tenant_id, fx.tenantA);
      assert.equal(record.state, 'pending');
      assert.equal(record.audio_ext, '.m4a');
      assert.equal(record.duration_ms, 1500);
    } finally {
      fx.cleanup();
    }
  });

  // Round-trip regression (2026-11-03 incident): the route pre-generates the
  // directory id while createDictation minted its own, so the phone's
  // GET /api/v1/dictations/<record.id> resolved a path that never existed.
  it('POST then GET by the returned id finds the record', async () => {
    const fx = makeFixture();
    try {
      const boundary = 'test-boundary-roundtrip';
      const audioData = Buffer.from('fake audio content');
      const body = makeMultipartBody([
        { name: 'audio', filename: 'recording.m4a', data: audioData, contentType: 'audio/mp4' },
      ], boundary);

      const post = await fx.handle({
        method: 'POST',
        pathname: '/api/v1/dictations',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        remoteAddress: '127.0.0.1',
      });

      assert.equal(post.status, 200);
      const { id } = post.body as { id: string };
      assert.match(id, /^dic-[0-9a-f]{12}$/);

      const get = await fx.handle({
        method: 'GET',
        pathname: `/api/v1/dictations/${id}`,
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
        },
        body: Buffer.from(''),
        remoteAddress: '127.0.0.1',
      });

      assert.equal(get.status, 200);
      const record = get.body as Record<string, unknown>;
      assert.equal(record.id, id);
      assert.equal(record.state, 'pending');
    } finally {
      fx.cleanup();
    }
  });

  it('returns 404 for foreign tenant (same as unknown id)', async () => {
    const fx = makeFixture();
    try {
      const { createDictation, generateId } = await import('../dictation-store.js');
      const dictationId = generateId();
      const dictationDir = join(fx.deps.filesDir, 'dictation', dictationId);
      mkdirSync(dictationDir, { recursive: true });
      const createdRecord = createDictation(dictationDir, fx.tenantA, '.m4a', 1500, dictationId);
      assert.equal(createdRecord.id, dictationId);

      const response = await fx.handle({
        method: 'GET',
        pathname: `/api/v1/dictations/${dictationId}`,
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authB,
        },
        body: Buffer.from(''),
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 404);
      const result = response.body as { ok: false; error: string };
      assert.equal(result.error, 'not found');
    } finally {
      fx.cleanup();
    }
  });

  it('returns 404 for non-existent id', async () => {
    const fx = makeFixture();
    try {
      const response = await fx.handle({
        method: 'GET',
        pathname: '/api/v1/dictations/dic-000000000000',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
        },
        body: Buffer.from(''),
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 404);
      const result = response.body as { ok: false; error: string };
      assert.equal(result.error, 'not found');
    } finally {
      fx.cleanup();
    }
  });

  it('returns 404 for invalid id format', async () => {
    const fx = makeFixture();
    try {
      const response = await fx.handle({
        method: 'GET',
        pathname: '/api/v1/dictations/invalid-id',
        query: new URLSearchParams(),
        headers: {
          'authorization': fx.authA,
        },
        body: Buffer.from(''),
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 404);
    } finally {
      fx.cleanup();
    }
  });

  it('returns 401 for unauthenticated requests', async () => {
    const fx = makeFixture();
    try {
      const { createDictation, generateId } = await import('../dictation-store.js');
      const dictationId = generateId();
      const dictationDir = join(fx.deps.filesDir, 'dictation', dictationId);
      mkdirSync(dictationDir, { recursive: true });
      const createdRecord = createDictation(dictationDir, fx.tenantA, '.m4a', 1500, dictationId);
      assert.equal(createdRecord.id, dictationId);

      const response = await fx.handle({
        method: 'GET',
        pathname: `/api/v1/dictations/${dictationId}`,
        query: new URLSearchParams(),
        headers: {},
        body: Buffer.from(''),
        remoteAddress: '127.0.0.1',
      });

      assert.equal(response.status, 401);
      const result = response.body as { ok: false; error: string };
      assert.equal(result.error, 'unauthorized');
    } finally {
      fx.cleanup();
    }
  });
});