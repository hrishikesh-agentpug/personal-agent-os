/**
 * W4 command-palette tests (spec plans/2026-09-27-telegram-optional-channel-
 * W4-SPEC.md §2 WP-1, pinned cases a–k). Router-level cases drive the same
 * makeFixture/seedSession/makeReq shape as routes.test.ts with the two new
 * RouteDeps seams (commandAuditPath → a temp file, commandSpawnFn → an
 * EventEmitter child stub that emits 'spawn'/'error' via setImmediate so the
 * handler's settle listeners attach first). The spawn seam is the ONLY fake —
 * the real router, session auth, dedup, rate window and audit file all run.
 * Dedup-TTL expiry (case i) is a direct createCommandPalette unit case on a
 * fake `now` seam — the router has no knob for it.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';
import { createCommandPalette, COMMAND_DEDUP_TTL_MS } from '../command-palette.js';

// Same doctrine as routes.test.ts — pin the JWT secret so verifyJwt never
// touches the real ~/.pa/voice-inbox/jwt-secret.
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-command-palette';

// --- fixtures -------------------------------------------------------------------

const REF_ID_RE = /^s-[0-9a-f]{12}$/;

interface SpawnCall {
  cmd: string;
  args: readonly string[];
  opts: SpawnOptions;
}

interface SpawnSpy {
  calls: SpawnCall[];
  /** What the stub child emits after attach: 'spawn' (default), 'error', or
   *  'silent' (neither — exercises the 3 s settle bound; unused per-spec). */
  mode: 'spawn' | 'error' | 'silent';
  fn: (cmd: string, args: readonly string[], opts: SpawnOptions) => ChildProcess;
}

function makeSpawnSpy(): SpawnSpy {
  const spy: SpawnSpy = {
    calls: [],
    mode: 'spawn',
    fn: (cmd, args, opts) => {
      spy.calls.push({ cmd, args, opts });
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => {};
      setImmediate(() => {
        if (spy.mode === 'spawn') child.emit('spawn');
        else if (spy.mode === 'error') child.emit('error', new Error('spawn pa ENOENT'));
      });
      return child as unknown as ChildProcess;
    },
  };
  return spy;
}

interface Fixture {
  dir: string;
  db: ReturnType<typeof openLedger>;
  deps: RouteDeps;
  handle: ReturnType<typeof createRouter>;
  spy: SpawnSpy;
  auditPath: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-commands-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(join(dir, 'telegram-topic-names.json'), JSON.stringify({ '-1001234567890': { 1040: { name: 'Inbox' } } }), 'utf8');
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  const spy = makeSpawnSpy();
  const auditPath = join(dir, 'logs', 'command-audit.jsonl');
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
    commandAuditPath: auditPath,
    commandSpawnFn: spy.fn as unknown as typeof nodeSpawn,
  };
  return {
    dir,
    db,
    deps,
    spy,
    auditPath,
    handle: createRouter(deps),
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Seed the spec-pinned tenant (telegramUserId 424242 ⇒ tenant_id 't-424242'). */
function seedSession(fx: Fixture): string {
  const tenant = upsertTenant(fx.db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(fx.db, tenant.tenant_id, 168);
  return `Bearer ${token}`;
}

function makeReq(method: string, path: string, opts: { auth?: string; json?: unknown; body?: Buffer } = {}): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = {};
  if (opts.auth) headers['authorization'] = opts.auth;
  let body = opts.body;
  if (opts.json !== undefined) {
    body = Buffer.from(JSON.stringify(opts.json), 'utf8');
    headers['content-type'] = 'application/json';
  }
  return {
    method,
    pathname: url.pathname,
    query: url.searchParams,
    headers,
    body: body ?? Buffer.alloc(0),
    remoteAddress: '203.0.113.9',
  };
}

function auditLines(fx: Fixture): Array<Record<string, unknown>> {
  return readFileSync(fx.auditPath, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

// --- router-level cases (a–h, j, k) ---------------------------------------------

describe('command palette endpoint', () => {
  it('a: GET /commands returns the allowlist verbatim, in map order', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      const res = await fx.handle(makeReq('GET', '/api/v1/commands', { auth }));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        ok: true,
        commands: [
          { name: 'commit', label: 'Commit pending changes' },
          { name: 'push', label: 'Publish (merge now, main tonight)' },
          { name: 'push-public', label: 'Push the public mirror' },
          { name: 'investigate-flagged', label: 'Investigate flagged changes' },
        ],
      });
    } finally {
      fx.cleanup();
    }
  });

  it('b: POST starts the skill and spawns pa run with the verbatim lane-executor shape', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'c1' } }));
      assert.equal(res.status, 200);
      const body = res.body as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.command, 'push');
      assert.match(String(body.ref_id), REF_ID_RE);
      assert.equal(body.status, 'started');
      assert.equal(fx.spy.calls.length, 1);
      assert.equal(fx.spy.calls[0].cmd, 'pa');
      assert.deepEqual([...fx.spy.calls[0].args], ['run', 'push']);
      assert.deepEqual(fx.spy.calls[0].opts, {
        cwd: fx.deps.repoRoot,
        detached: true,
        stdio: 'ignore',
        shell: true,
        windowsHide: true,
      });
    } finally {
      fx.cleanup();
    }
  });

  it('c: every allowlisted name spawns pa run <same-name> exactly once', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      for (const name of ['commit', 'push', 'push-public', 'investigate-flagged']) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name, client_id: `cid-${name}` } }));
        assert.equal(res.status, 200, name);
        assert.equal((res.body as Record<string, unknown>).status, 'started');
      }
      assert.equal(fx.spy.calls.length, 4);
      for (const [i, name] of ['commit', 'push', 'push-public', 'investigate-flagged'].entries()) {
        assert.equal(fx.spy.calls[i].cmd, 'pa');
        assert.deepEqual([...fx.spy.calls[i].args], ['run', name]);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('d: a second POST with the same client_id is 409-suppressed — relay retry never double-runs', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      const first = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'c1' } }));
      assert.equal(first.status, 200);
      const second = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'c1' } }));
      assert.equal(second.status, 409);
      assert.deepEqual(second.body, { ok: false, error: 'command already in flight' });
      assert.equal(fx.spy.calls.length, 1);
    } finally {
      fx.cleanup();
    }
  });

  it("e: a name outside the allowlist is 404 'unknown command' and never spawns — incl. 'constructor'", async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      for (const name of ['rm -rf', 'constructor']) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name, client_id: 'x' } }));
        assert.equal(res.status, 404, name);
        assert.deepEqual(res.body, { ok: false, error: 'unknown command' });
      }
      // missing + non-string names are the same 404 surface (never a 400-with-echo)
      for (const json of [{ client_id: 'x' }, { name: 42, client_id: 'x' }]) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json }));
        assert.equal(res.status, 404);
        assert.deepEqual(res.body, { ok: false, error: 'unknown command' });
      }
      assert.equal(fx.spy.calls.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('f: client_id validation and non-object bodies are pinned 400s', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      for (const json of [
        { name: 'push' },                                   // missing
        { name: 'push', client_id: '' },                  // empty
        { name: 'push', client_id: 'x'.repeat(129) },     // >128
        { name: 'push', client_id: 7 },                   // non-string
      ]) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json }));
        assert.equal(res.status, 400, JSON.stringify(json).slice(0, 60));
        assert.deepEqual(res.body, { ok: false, error: 'client_id required' });
      }
      for (const raw of ['[1,2]', '{not json']) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, body: Buffer.from(raw) }));
        assert.equal(res.status, 400, raw);
        assert.deepEqual(res.body, { ok: false, error: 'invalid json' });
      }
      assert.equal(fx.spy.calls.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('g: the 7th accepted POST in the window is 429 — a dedup-suppressed retry never spends budget', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      // Six distinct client_ids consume the window.
      for (let i = 1; i <= 6; i++) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: `g-${i}` } }));
        assert.equal(res.status, 200, `spend ${i}`);
      }
      // A dedup hit does NOT spend budget…
      const dup = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'g-1' } }));
      assert.equal(dup.status, 409);
      // …so the next FRESH client_id is the 7th and 429s (6 spent, not 7).
      const seventh = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'g-7' } }));
      assert.equal(seventh.status, 429);
      assert.deepEqual(seventh.body, { ok: false, error: 'rate limited' });
      assert.equal(fx.spy.calls.length, 6);
      const lines = auditLines(fx);
      const last = lines[lines.length - 1];
      assert.equal(last.outcome, 'rate-limited');
      assert.equal(last.client_id, 'g-7');
    } finally {
      fx.cleanup();
    }
  });

  it('h: the audit file carries every command decision — all five outcomes with ref_id', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      // 4 × started (all four names — the 'started(4)' pin).
      for (const name of ['commit', 'push', 'push-public', 'investigate-flagged']) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name, client_id: `h-${name}` } }));
        assert.equal(res.status, 200, name);
      }
      // 1 × dedup-suppressed.
      const dup = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'h-push' } }));
      assert.equal(dup.status, 409);
      // 1 × unknown-command.
      const unknown = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'rm -rf', client_id: 'hx' } }));
      assert.equal(unknown.status, 404);
      // 2 × spawn-failed (the second proves the failed client's retry is NOT
      // 409 — the dedup entry was deleted: 4+2 = 6 budget spent).
      fx.spy.mode = 'error';
      for (const cid of ['h-f1', 'h-f1']) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'commit', client_id: cid } }));
        assert.equal(res.status, 500, cid);
        assert.deepEqual(res.body, { ok: false, error: 'could not start command' });
      }
      // 1 × rate-limited (7th spender).
      const limited = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'h-over' } }));
      assert.equal(limited.status, 429);

      const lines = auditLines(fx);
      assert.equal(lines.length, 9, JSON.stringify(lines));
      const counts: Record<string, number> = {};
      for (const l of lines) {
        counts[String(l.outcome)] = (counts[String(l.outcome)] ?? 0) + 1;
        // Every audited event: exact field contract.
        assert.equal(typeof l.ts, 'string');
        assert.ok(!Number.isNaN(Date.parse(String(l.ts))));
        assert.equal(l.tenant, 't-424242');
        assert.equal(typeof l.command, 'string');
        assert.equal(typeof l.client_id, 'string');
        assert.match(String(l.ref_id), REF_ID_RE);
        assert.ok(['started', 'dedup-suppressed', 'rate-limited', 'unknown-command', 'spawn-failed'].includes(String(l.outcome)));
      }
      assert.deepEqual(counts, {
        started: 4,
        'dedup-suppressed': 1,
        'unknown-command': 1,
        'spawn-failed': 2,
        'rate-limited': 1,
      });
      // spawn-failed lines carry detail; the dedup-suppressed line's ref_id is
      // fresh (the original ref lives only in the dedup map for forensics).
      const failed = lines.filter((l) => l.outcome === 'spawn-failed');
      for (const l of failed) {
        assert.equal(typeof l.detail, 'string');
        assert.ok(String(l.detail).length > 0 && String(l.detail).length <= 300);
      }
      const suppressed = lines.find((l) => l.outcome === 'dedup-suppressed');
      const originalStarted = lines.find((l) => l.outcome === 'started' && l.command === 'push');
      assert.notEqual(suppressed?.ref_id, originalStarted?.ref_id);
      assert.equal(fx.spy.calls.length, 6);
    } finally {
      fx.cleanup();
    }
  });

  it('j: unauthenticated and ingest-token-shaped Bearers are exactly the pinned 401', async () => {
    const fx = makeFixture();
    try {
      for (const auth of [undefined, 'Bearer screencast-ingest-token-shaped-garbage', 'Basic dXNlcg==']) {
        const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: 'j1' } }));
        assert.equal(res.status, 401, String(auth));
        assert.deepEqual(res.body, { ok: false, error: 'unauthorized' });
      }
      assert.equal(fx.spy.calls.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('k: deeper paths 404 and other methods 405', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      const deep = await fx.handle(makeReq('GET', '/api/v1/commands/x', { auth }));
      assert.equal(deep.status, 404);
      assert.deepEqual(deep.body, { ok: false, error: 'not found' });
      for (const method of ['DELETE', 'PUT']) {
        const res = await fx.handle(makeReq(method, '/api/v1/commands', { auth }));
        assert.equal(res.status, 405, method);
        assert.deepEqual(res.body, { ok: false, error: 'method not allowed' });
      }
      assert.equal(fx.spy.calls.length, 0);
    } finally {
      fx.cleanup();
    }
  });
});

// --- direct palette unit cases (i) -----------------------------------------------

describe('command palette unit', () => {
  const tenant = { tenant_id: 't-424242' };
  const post = (name: string, client_id: string) => ({ body: Buffer.from(JSON.stringify({ name, client_id }), 'utf8') });

  function makePalette(dir: string, nowRef: { ms: number }) {
    const spy = makeSpawnSpy();
    const palette = createCommandPalette({
      auditPath: join(dir, 'logs', 'command-audit.jsonl'),
      spawnFn: spy.fn as unknown as typeof nodeSpawn,
      now: () => new Date(nowRef.ms),
      repoRoot: '/repo',
      logFn: () => {},
    });
    return { palette, spy };
  }

  it('i: a dedup entry expires after COMMAND_DEDUP_TTL_MS — the same client_id re-executes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-palette-unit-'));
    try {
      const nowRef = { ms: 1_000_000 };
      const { palette, spy } = makePalette(dir, nowRef);
      const first = await palette.run(post('push', 'ttl-1'), tenant);
      assert.equal(first.status, 200);
      // Still inside the window ⇒ suppressed.
      nowRef.ms += COMMAND_DEDUP_TTL_MS - 1;
      const dup = await palette.run(post('push', 'ttl-1'), tenant);
      assert.equal(dup.status, 409);
      assert.equal(spy.calls.length, 1);
      // Past the window ⇒ the lazy sweep drops it and the retry re-executes.
      nowRef.ms += 2;
      const second = await palette.run(post('push', 'ttl-1'), tenant);
      assert.equal(second.status, 200);
      assert.equal(spy.calls.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('i-bonus: the window is tenant-scoped — the same client_id on another tenant is its own intent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-palette-unit-'));
    try {
      const nowRef = { ms: 1_000_000 };
      const { palette, spy } = makePalette(dir, nowRef);
      await palette.run(post('push', 'shared'), tenant);
      const other = await palette.run(post('push', 'shared'), { tenant_id: 't-999999' });
      assert.equal(other.status, 200);
      assert.equal(spy.calls.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unit: list() is the allowlist in map order; spawn-failed deletes the dedup entry and reports detail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-palette-unit-'));
    try {
      const nowRef = { ms: 1_000_000 };
      const { palette, spy } = makePalette(dir, nowRef);
      const listed = palette.list();
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body, {
        ok: true,
        commands: [
          { name: 'commit', label: 'Commit pending changes' },
          { name: 'push', label: 'Publish (merge now, main tonight)' },
          { name: 'push-public', label: 'Push the public mirror' },
          { name: 'investigate-flagged', label: 'Investigate flagged changes' },
        ],
      });
      spy.mode = 'error';
      const failed = await palette.run(post('commit', 'u-f1'), tenant);
      assert.equal(failed.status, 500);
      assert.deepEqual(failed.body, { ok: false, error: 'could not start command' });
      // Same client_id retries — never 409.
      const retry = await palette.run(post('commit', 'u-f1'), tenant);
      assert.equal(retry.status, 500);
      const lines = readFileSync(join(dir, 'logs', 'command-audit.jsonl'), 'utf8')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(lines.length, 2);
      for (const l of lines) {
        assert.equal(l.outcome, 'spawn-failed');
        assert.equal(l.command, 'commit');
        assert.equal(l.client_id, 'u-f1');
        assert.match(String(l.ref_id), REF_ID_RE);
        assert.equal(l.detail, 'spawn pa ENOENT');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- W4 audit-field clamp (§7 amendment — WP-1 verifier LOW, accepted) --------

describe('command palette audit-field clamp (§7 amendment)', () => {
  it('clamp-name: a 500-char name is still 404 on the wire, and the AUDITED command is capped ≤200', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      const longName = 'rm-' + 'x'.repeat(497); // 500 chars, never allowlisted
      const res = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: longName, client_id: 'clamp-1' } }));
      // The cap is on the audited field, never the wire echo — the 404 still fires.
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'unknown command' });
      assert.equal(fx.spy.calls.length, 0);
      const lines = auditLines(fx);
      assert.equal(lines.length, 1);
      const line = lines[0];
      assert.equal(line.outcome, 'unknown-command');
      assert.equal(line.command, longName.slice(0, 200), 'the audited command is truncated, not echoed verbatim');
      assert.ok(String(line.command).length <= 200);
      // client_id within limit passes through unclamped.
      assert.equal(line.client_id, 'clamp-1');
      assert.match(String(line.ref_id), REF_ID_RE);
    } finally {
      fx.cleanup();
    }
  });

  it('clamp-client-id: an oversized client_id on an unknown name is audited ≤200; on a known name it is a wire-400 and stays UNAUDITED', async () => {
    const fx = makeFixture();
    try {
      const auth = seedSession(fx);
      const longCid = 'cid-' + 'y'.repeat(496); // 500 chars — fails wire validation
      // Unknown name reaches a command decision BEFORE client_id validation ⇒
      // audited, with the audited client_id clamped.
      const unknown = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'rm -rf', client_id: longCid } }));
      assert.equal(unknown.status, 404);
      let lines = auditLines(fx);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].outcome, 'unknown-command');
      assert.equal(lines[0].client_id, longCid.slice(0, 200), 'the audited client_id is truncated at AUDIT_FIELD_MAX');
      assert.ok(String(lines[0].client_id).length <= 200);

      // The WP-1 deviation ruling stands: a client_id wire-validation failure
      // on a KNOWN name is a 400 with NO audit line (wire-level reject).
      const bad = await fx.handle(makeReq('POST', '/api/v1/commands', { auth, json: { name: 'push', client_id: longCid } }));
      assert.equal(bad.status, 400);
      assert.deepEqual(bad.body, { ok: false, error: 'client_id required' });
      lines = auditLines(fx);
      assert.equal(lines.length, 1, 'the 400 left no audit line — wire 400s are unaudited');
      assert.equal(fx.spy.calls.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('clamp-detail: a long spawn-error message is audited ≤200 chars', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-palette-clamp-'));
    try {
      const auditPath = join(dir, 'logs', 'command-audit.jsonl');
      const longErr = 'spawn pa failed: ' + 'e'.repeat(500);
      const spawnFn = ((_cmd: string, _args: readonly string[], _opts: unknown) => {
        const child = new EventEmitter() as EventEmitter & { unref: () => void };
        child.unref = () => {};
        setImmediate(() => child.emit('error', new Error(longErr)));
        return child as unknown as ChildProcess;
      }) as unknown as typeof nodeSpawn;
      const palette = createCommandPalette({
        auditPath,
        spawnFn,
        repoRoot: '/repo',
        logFn: () => {},
      });
      const res = await palette.run(
        { body: Buffer.from(JSON.stringify({ name: 'push', client_id: 'clamp-d' }), 'utf8') },
        { tenant_id: 't-424242' },
      );
      assert.equal(res.status, 500);
      const lines = readFileSync(auditPath, 'utf8')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].outcome, 'spawn-failed');
      assert.equal(lines[0].detail, longErr.slice(0, 200), 'the audited detail is truncated at AUDIT_FIELD_MAX');
      assert.ok(String(lines[0].detail).length <= 200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
