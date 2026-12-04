/**
 * Shell-version header verification (2026-10-24 WP-1).
 *
 * Verifies that the server decorates HTTP responses with `x-shell-version`
 * (read from public/sw.js's SHELL_CACHE) so the client can detect a new shell
 * on disk within its 4 s poll tick — the primary trigger on *.workers.dev
 * where SSE /stream is disabled.
 *
 * Tests:
 *   1. shellVersionReader.current() extracts the version from public/sw.js.
 *   2. sendJsonPayload / sendHtml attach x-shell-version matching the reader.
 *   3. sendJsonPayload sets access-control-expose-headers to expose x-shell-version.
 *   4. No crash when sw.js is missing (returns null, headers silently omitted).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerResponse } from 'node:http';
import { createShellVersionReader } from '../event-stream.js';
import { sendJsonPayload, sendHtml, shellVersionReader } from '../server.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const PUBLIC_DIR = join(PKG_ROOT, 'public');
const SW_PATH = join(PUBLIC_DIR, 'sw.js');

const SHELL_CACHE_RE = /SHELL_CACHE\s*=\s*'voice-inbox-shell-(v\d+)'/;

/** Minimal ServerResponse stand-in: captures writeHead status + headers and
 *  the end() body. Cast to `ServerResponse` at call sites — the two functions
 *  under test only call res.writeHead(status, headers) and res.end(data). */
class MockResponse {
  statusCode = 0;
  headers: Record<string, string> = {};
  body = '';
  writeHead(status: number, headers: Record<string, string>): this {
    this.statusCode = status;
    this.headers = { ...headers };
    return this;
  }
  end(data?: string): void {
    if (data !== undefined) this.body = data;
  }
}

function mockRes(): MockResponse {
  return new MockResponse();
}

describe('shell-version-header', () => {
  describe('shellVersionReader.current() extracts the version from public/sw.js', () => {
    it('reads the SHELL_CACHE version from the real sw.js on disk', () => {
      const swContent = readFileSync(SW_PATH, 'utf8');
      const match = SHELL_CACHE_RE.exec(swContent);
      assert.ok(match, 'public/sw.js must contain a SHELL_CACHE definition');
      const expected = match[1];
      assert.match(expected, /^v\d+$/);
      assert.equal(shellVersionReader.current(), expected);
    });

    it('currentShellVersion() agrees with the reader over public/sw.js', () => {
      const reader = createShellVersionReader(SW_PATH);
      assert.equal(shellVersionReader.current(), reader.current());
    });
  });

  describe('sendJsonPayload attaches x-shell-version', () => {
    it('matches shellVersionReader.current()', () => {
      const res = mockRes();
      sendJsonPayload(res as unknown as ServerResponse, 200, '{"ok":true}');
      const ver = shellVersionReader.current();
      assert.ok(ver, 'expected a non-null version from public/sw.js');
      assert.equal(res.headers['x-shell-version'], ver);
    });

    it('sets access-control-expose-headers to x-shell-version', () => {
      const res = mockRes();
      sendJsonPayload(res as unknown as ServerResponse, 200, '{"ok":true}');
      assert.equal(res.headers['access-control-expose-headers'], 'x-shell-version');
    });

    it('writes the JSON payload body unchanged', () => {
      const res = mockRes();
      const payload = '{"ok":true,"data":"test"}';
      sendJsonPayload(res as unknown as ServerResponse, 200, payload);
      assert.equal(res.body, payload);
    });

    it('merges extraHeaders without clobbering x-shell-version', () => {
      const res = mockRes();
      sendJsonPayload(res as unknown as ServerResponse, 200, '{}', undefined, { etag: 'W/"abc"' });
      assert.equal(res.headers['etag'], 'W/"abc"');
      assert.equal(res.headers['x-shell-version'], shellVersionReader.current());
      assert.equal(res.headers['access-control-expose-headers'], 'x-shell-version');
    });
  });

  describe('sendHtml attaches x-shell-version', () => {
    it('matches shellVersionReader.current()', () => {
      const res = mockRes();
      sendHtml(res as unknown as ServerResponse, 200, '<html></html>');
      const ver = shellVersionReader.current();
      assert.ok(ver, 'expected a non-null version from public/sw.js');
      assert.equal(res.headers['x-shell-version'], ver);
    });

    it('does not set access-control-expose-headers (HTML, not an API response)', () => {
      const res = mockRes();
      sendHtml(res as unknown as ServerResponse, 200, '<html></html>');
      assert.equal(res.headers['access-control-expose-headers'], undefined);
    });

    it('writes the HTML body unchanged', () => {
      const res = mockRes();
      const html = '<html><body>hello</body></html>';
      sendHtml(res as unknown as ServerResponse, 200, html);
      assert.equal(res.body, html);
    });
  });

  describe('crash safety: missing or unparseable sw.js', () => {
    it('returns null (never throws) for a non-existent sw.js', () => {
      const reader = createShellVersionReader(join(PKG_ROOT, 'no-such-sw.js'));
      assert.doesNotThrow(() => reader.current());
      assert.equal(reader.current(), null);
    });

    it('returns null for a sw.js without a parseable SHELL_CACHE', () => {
      const reader = createShellVersionReader(join(PKG_ROOT, 'public', 'index.html'));
      assert.doesNotThrow(() => reader.current());
      assert.equal(reader.current(), null);
    });
  });
});
