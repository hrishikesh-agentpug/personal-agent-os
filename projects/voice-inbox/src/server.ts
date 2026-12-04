/**
 * Voice-inbox API server (AI-201 WP-B, §6): node:http — no web framework, no
 * bundler. Binds 127.0.0.1 ONLY (the tunnel dials it locally; never
 * 0.0.0.0). Serves the PWA's static shell from `public/` and forwards
 * `/api/v1/*` to the router in routes.ts.
 *
 * `--check` mode: validates config + opens/creates the ledger, prints
 *   voice-inbox: config ok, ledger ok (schema v17)
 * and exits 0 (the §12 gate string — an exact-match assertion, so any
 * fallback text is a failure).
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import type { Duplex } from 'node:stream';
import {
  answersDir,
  CONFIG_DEFAULTS,
  filesDir,
  ledgerPath,
  loadConfig,
  pairingCodesPath,
  routeQueuePath,
  requestLogPath,
  splitTopicKey,
  topicNamesPath,
  voiceInboxDir,
} from './config.js';
import { LEDGER_SCHEMA_VERSION, openLedger } from './ledger.js';
import { bindSqliteDriver } from './sqlite-driver.js';
import { runSqliteGuard } from './sqlite-guard.js';
import { createRouter, type ApiRequest, type RouteDeps } from './routes.js';
import { pairGateOpen } from './pair-gate.js';
import { createScreencastStore } from './screencast-store.js';
import { createScreencastInputStore } from './screencast-input-store.js';
import { createRequestLogger, redactPathForLog } from './request-log.js';
import { edgeFactsOf } from './edge-trust.js';
import { authenticateSession, resolveJwtSecret, sha256Hex } from './identity.js';
import {
  createEventHub,
  createShellNudge,
  createShellVersionReader,
  startChangeWatcher,
  startShellWatcher,
  type EventHub,
} from './event-stream.js';
import { startStepSnapshots } from './step-snapshots.js';
import { decideRawFrame, deriveFrameTicketKey, RAW_FRAME_REFUSAL_HEADERS, RAW_FRAME_REFUSAL_HTML, RAW_FRAME_SERVE_HEADERS } from './frame-route.js';
import { repoRootFromModule } from './repo-root.js';
import { startChannelEngine } from './channel-engine.js';
import { WAITING_AUTO_START_GRACE_MS, runWaitingSweep } from './waiting-sweep.js';
import { registerRouteQueueKick } from './bridge-writer.js';
import { conditionalJson } from './conditional-get.js';
import { startDescriptorPublish } from './gateway-publish.js';
import { startDoctorWatcher, stopDoctorWatcher } from './doctor.js';
import { prewarmSystemStatus } from './system-status.js';
import { prewarmLaneRows } from './system-surface.js';

// dist is FLAT (tsconfig pins rootDir: ./src → compiled server is dist/server.js,
// not dist/src/server.js) — the package root is ONE level up from the module.
const MODULE_DIR = dirname(fileURLToPath(import.meta.url)); // dist
const PKG_ROOT = resolve(MODULE_DIR, '..'); // projects/voice-inbox
const STATIC_ROOT = join(PKG_ROOT, 'public');

// The raw-html frame guard (U-EXFIL round 4, 2026-11-27): read ONCE at
// startup and handed to every /frames/raw decision (frameGuard below). The
// canonical text lives in public/frame-guard.js — the client srcdoc fallback
// carries a twin copy pinned byte-equal by the answer-shapes suite. A missing
// file throws here ON PURPOSE: the route must never serve unguarded (fail
// loud at boot, not silent per request).
const FRAME_GUARD_TEXT = readFileSync(join(STATIC_ROOT, 'frame-guard.js'), 'utf8');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  /* v194 hotfix (2026-11-03): APK installs from the app's WebView failed with
   * "package appears to be invalid" — the generic octet-stream type made Android's
   * download path treat the file as unknown binary. The proper archive type lets the
   * downloader name and complete the file. */
  '.apk': 'application/vnd.android.package-archive',
};

/** WS upgrade path, consistent with the relay client URL algorithm (spec D1). */
export const WS_PATH = '/api/v1/ws';

/** AI-236: repo root is TWO levels above this package (…/<repo>/projects/voice-inbox). */
const REPO_ROOT = repoRootFromModule(import.meta.url);

/**
 * Server-to-client shell update enforcement (2026-10-24 WP-1): a module-scope
 * reader over the SAME sw.js the shell watcher polls, so responses can decorate
 * HTTP headers with `x-shell-version` — the client detects a new shell on disk
 * even while it is in degraded mode (slow poll) or on *.workers.dev, where the
 * WS nudge is unavailable. One reader per process (shared by the nudge below,
 * the WS replay, and the header decorator). WS is primary; the 30 s disconnected
 * poll + 10-min silence watchdog replaces the 4 s always-on interval.
 */
export const shellVersionReader = createShellVersionReader(join(STATIC_ROOT, 'sw.js'));
export function currentShellVersion(): string | null {
  return shellVersionReader.current();
}

interface RequestRecord {
  status: number;
  bytesOut: number;
}

export function serveStatic(pathname: string, res: ServerResponse, record: RequestRecord): void {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = resolve(STATIC_ROOT, relative);
  // Traversal guard: the resolved path must stay inside public/.
  if (target !== STATIC_ROOT && !target.startsWith(STATIC_ROOT + sep)) {
    record.status = 404;
    record.bytesOut = Buffer.byteLength(JSON.stringify({ ok: false, error: 'not found' }));
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
    return;
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    record.status = 404;
    record.bytesOut = Buffer.byteLength(JSON.stringify({ ok: false, error: 'not found' }));
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
    return;
  }
  const type = MIME_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
  const headers: Record<string, string> = { 'content-type': type };
  /* Same hotfix: an explicit length lets Android's downloader finish the file —
   * a streamed response without one can save truncated and fail install. */
  if (type === 'application/vnd.android.package-archive') {
    headers['content-length'] = String(statSync(target).size);
  }
  if (relative === 'sw.js') {
    headers['cache-control'] = 'no-cache, no-store, must-revalidate';
  }
  const shellVer = currentShellVersion();
  if (shellVer) {
    headers['x-shell-version'] = shellVer;
  }
  res.writeHead(200, headers);
  record.status = 200;
  record.bytesOut = statSync(target).size;
  createReadStream(target).pipe(res);
}

/** Buffer the request body with a hard cap; resolve null when over it. */
function readBody(req: IncomingMessage, capBytes: number): Promise<Buffer | null> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > capBytes) {
        over = true;
        chunks.length = 0;
        req.destroy();
        resolvePromise(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!over) resolvePromise(Buffer.concat(chunks));
    });
    req.on('error', () => resolvePromise(null));
    req.on('close', () => {
      if (!over) resolvePromise(Buffer.concat(chunks));
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, record?: RequestRecord): void {
  // body == null (or undefined) → an EMPTY payload, not the text "null": a
  // 204 (the live-frame pull's no-frame answer) must not carry a body, and
  // Node refuses non-empty writes on one (ERR_HTTP_BODY_NOT_ALLOWED).
  const payload = body === null || body === undefined ? '' : JSON.stringify(body);
  sendJsonPayload(res, status, payload, record);
}

/** Relay speed RS2: writes an already-serialized JSON payload; extraHeaders
 *  ride after the fixed pair (the conditional-GET etag). */
export function sendJsonPayload(
  res: ServerResponse,
  status: number,
  payload: string,
  record?: RequestRecord,
  extraHeaders: Record<string, string> = {}
): void {
  if (record) {
    record.status = status;
    record.bytesOut = Buffer.byteLength(payload);
  }
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  };
  const shellVer = currentShellVersion();
  if (shellVer) {
    headers['x-shell-version'] = shellVer;
    headers['access-control-expose-headers'] = 'x-shell-version';
  }
  res.writeHead(status, headers);
  res.end(payload);
}

/** C1: the callback's phone-facing landing page — an exact HTML string, no
 * CSS, no script, no external asset (§3.5). */
export function sendHtml(res: ServerResponse, status: number, html: string, record?: RequestRecord): void {
  if (record) {
    record.status = status;
    record.bytesOut = Buffer.byteLength(html);
  }
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  };
  const shellVer = currentShellVersion();
  if (shellVer) {
    headers['x-shell-version'] = shellVer;
  }
  res.writeHead(status, headers);
  res.end(html);
}

/** Content-Disposition for a signed attachment download (2026-09-28): a pure
 * printable-ASCII name with no `"` and no `\` is quoted verbatim; anything
 * else gets an ASCII fallback (`download` + dot-extension, possibly empty)
 * plus an RFC 5987 `filename*` encoding of the real name. */
function contentDispositionHeader(name: string): string {
  if (/^[\x20-\x7E]+$/.test(name) && !name.includes('"') && !name.includes('\\')) {
    return `attachment; filename="${name}"`;
  }
  // extname can carry CRLF (breaks writeHead's header validation → 500) or a
  // quote (malformed header) from the raw name — the fallback extension is
  // cosmetic, so derive it from a stripped copy.
  return `attachment; filename="download${extname(name.replace(/[^\x20-\x7E]/g, '').replace(/["\\]/g, ''))}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** The audio-playback route (`GET /tasks/:id/audio`) and the signed
 * attachment download route (`GET /download/:token`): streams the file the
 * router already resolved and (tenant-)checked. When the router supplies
 * `downloadName`, a Content-Disposition attachment header names the file so
 * the browser's own downloader saves it; without one the response renders
 * inline as before. A stat failure between resolution and streaming (file
 * removed mid-request) degrades to 404 rather than a 500 — the same
 * not-found shape the router itself would have sent. */
function sendFile(
  res: ServerResponse,
  file: { path: string; contentType: string; downloadName?: string },
  record: RequestRecord
): void {
  let size: number;
  try {
    size = statSync(file.path).size;
  } catch {
    record.status = 404;
    record.bytesOut = Buffer.byteLength(JSON.stringify({ ok: false, error: 'not found' }));
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
    return;
  }
  record.status = 200;
  record.bytesOut = size;
  const headers: Record<string, string | number> = {
    'content-type': file.contentType,
    'content-length': size,
    'cache-control': 'no-store',
  };
  if (file.downloadName) headers['content-disposition'] = contentDispositionHeader(file.downloadName);
  res.writeHead(200, headers);
  createReadStream(file.path).pipe(res);
}

/** AI-246: the ApiResponse.buffer shape — raw in-memory bytes (the live
 * screencast frame pull's JPEG) with an explicit content-type + length +
 * no-store. Not a file: nothing touches disk. */
function sendBuffer(
  res: ServerResponse,
  status: number,
  buffer: { data: Buffer; contentType: string },
  record?: RequestRecord
): void {
  if (record) {
    record.status = status;
    record.bytesOut = buffer.data.length;
  }
  res.writeHead(status, {
    'content-type': buffer.contentType,
    'content-length': buffer.data.length,
    'cache-control': 'no-store',
  });
  res.end(buffer.data);
}

async function main(): Promise<number> {
  const check = process.argv.includes('--check');

  // §6: the server refuses to start without voice_inbox.inbox_topic — the
  // ConfigError message names the key. Nothing prints to stdout on failure.
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  try {
    bindSqliteDriver();
  } catch (err) {
    console.error(`voice-inbox: sqlite driver not bound, continuing with this package's own copy: ${err instanceof Error ? err.message : String(err)}`);
  }
  const db = openLedger(ledgerPath());

  if (check) {
    db.close();
    console.log(`voice-inbox: config ok, ledger ok (schema v${LEDGER_SCHEMA_VERSION})`);
    return 0;
  }

  runSqliteGuard('boot', { repoRoot: REPO_ROOT });

  const routeDeps: RouteDeps = {
    db,
    config,
    repoRoot: REPO_ROOT,
    pairingCodesPath: pairingCodesPath(),
    routeQueuePath: routeQueuePath(),
    topicNamesPath: topicNamesPath(),
    answersDir: answersDir(),
    filesDir: filesDir(),
    pushStorageDir: voiceInboxDir(),
    // W5 (D6): POST /api/v1/pair's gate + mint. The mint still resolves
    // pa/dist LAZILY inside its closure (the worktree invariant: this
    // package must compile and --check-run without pa built); a resolution
    // failure maps to mint-unavailable (503), never a crash.
    // Gate rule (pair-gate.ts): the route is OPEN only while Google SSO is
    // NOT configured (empty/absent ssoAllowlist). The loopback socket + Host
    // checks in routes.ts are not sufficient: the relay poller and
    // `tailscale serve` both proxy internet clients from loopback with a
    // loopback-looking Host, so an SSO-configured deployment onboards via
    // Google or the on-box `pa pair` CLI instead. A fresh install without SSO
    // onboards via this route or the on-box `pa pair` CLI. The 404 cloak, 5/min/IP
    // cap and mint seam stay in routes.ts.
    pairGateFn: async () => pairGateOpen(config),
    mintPairFn: async () => {
      const pairing = await import('../../../pa/dist/src/lib/pairing-codes.js');
      const principal = pairing.resolveOperatorPrincipal();
      if (principal === null) return null;
      const stored = /^\d+$/.test(principal) ? Number(principal) : principal;
      const entry = pairing.appendPairingCode({
        principal: stored,
        chatId: 0,
        ttlMinutes: config.pairingTtlMinutes,
        pairingPath: pairingCodesPath(),
      });
      return { code: entry.code, expires_at: entry.expires_at };
    },
    // AI-246: the live-screencast frame store — in-memory only, never disk.
    screencastStore: createScreencastStore({
      ttlMs: (config.screencastFrameTtlSeconds ?? CONFIG_DEFAULTS.screencastFrameTtlSeconds) * 1000,
      maxBytes: config.screencastMaxFrameBytes ?? CONFIG_DEFAULTS.screencastMaxFrameBytes,
    }),
    // AI-246 v2: the operator-input command queue — in-memory only, never
    // disk. Constructed unconditionally like the frame store; the routes
    // 503 when screencast_input_enabled is false.
    screencastInputStore: createScreencastInputStore({
      maxQueuePerTask: config.screencastInputMaxQueue ?? CONFIG_DEFAULTS.screencastInputMaxQueue,
      maxTextLen: config.screencastInputMaxText ?? CONFIG_DEFAULTS.screencastInputMaxText,
      maxUrlLen: config.screencastInputMaxUrl ?? CONFIG_DEFAULTS.screencastInputMaxUrl,
      rateLimitPerSec: config.screencastInputRatePerSec ?? CONFIG_DEFAULTS.screencastInputRatePerSec,
    }),
  };
  const conditionalGetOn = config.conditionalGet !== false;
  const handle = createRouter(routeDeps);
  const logRequest = createRequestLogger(requestLogPath());

  // wp2-doctor-ui: start the background watcher that polls for doctor-run
  // completion every 30 s. Lives outside the router; delivers the result card
  // through task_complete.py --create (the ONE skill-deliverable door).
  startDoctorWatcher({
    config,
    repoRoot: REPO_ROOT,
  });

  // Live-update event hub (vi-6b1014ea197b, event-stream.ts): 'changed' fires
  // on any ledger write (this process's own or an out-of-process Python
  // worker's — see that file's module doc for why the watcher needs its own
  // connection); 'reload' fires when the PWA shell itself changed on disk,
  // independent of whether the server process restarted (a public/-only deploy
  // never touches dist/.build-stamp). WS is the only channel — the legacy
  // event-stream route was deleted in the ws-push cutover commit.
  const eventHub: EventHub = createEventHub();
  // Channel engine (channel wave W2 WP-4): drains route-queue-pwa.jsonl into
  // thread-shaped `0_<seq>` lanes. Behind the --check early return — --check
  // NEVER starts the engine. The call itself is unconditional: the engine's
  // own gate (PA_VOICE_INBOX_ENGINE !== '0' + channels.pwa.enabled) decides.
  const channelEngine = await startChannelEngine({ ledgerDb: db });
  runSqliteGuard('engine-loaded', { repoRoot: REPO_ROOT });
  registerRouteQueueKick(channelEngine.kick);
  // Follow-ups v2 (2026-11-15): late-bound — the router reads deps.followups
  // at call time, so sends into busy conversations reach the engine.
  if (channelEngine.followups !== undefined) routeDeps.followups = channelEngine.followups;
  if (channelEngine.notesEngine !== undefined) routeDeps.notesEngine = channelEngine.notesEngine;
  const changeWatcher = startChangeWatcher(ledgerPath(), () => {
    eventHub.broadcast('changed');
    channelEngine.kick();
  });
  // WP-5 (2026-09-22): persist the live frame at ask/answer/step boundaries —
  // its own readonly connection + the same change-watcher cadence; frames are
  // write-once-read-now, so a missed tick loses the moment forever.
  const stepSnapshots = startStepSnapshots({
    dbPath: ledgerPath(),
    filesDir: filesDir(),
    screencastStore: routeDeps.screencastStore,
  });
  const shellWatcher = startShellWatcher(join(STATIC_ROOT, 'sw.js'), () => eventHub.broadcast('reload'));
  // vi-7790f35108f8: replay the `reload` a client missed by connecting after
  // the sw.js edit (or reconnecting after a restart). The reader and the nudge
  // map are per-process; see event-stream.ts for the policy.
  const shellNudge = createShellNudge(shellVersionReader);

  // WebSocket server (ws-push SPEC §2.1.1): noServer mode, upgrade handled
  // on /api/v1/ws in server.on('upgrade') below.
  const wss = new WebSocketServer({ noServer: true });

  // Transport cap (vi-39ab14f84f14): 1 MB JSON slack plus whatever attachment
  // knobs are explicitly set; when NEITHER is set the cap is Infinity — no
  // transport limit at all, matching the no-cap default (size > Infinity is
  // never true). Accepted trade-off: the body buffers in memory before this
  // check, so an unbounded request is bounded only by the machine — fine for
  // a 127.0.0.1-only bind under an operator-directed no-cap default.
  const bodyCap =
    config.maxUploadMb === undefined && config.maxAttachmentTotalMb === undefined
      ? Infinity
      : (config.maxUploadMb !== undefined ? config.maxUploadMb * 1024 * 1024 : 0) +
        (config.maxAttachmentTotalMb !== undefined ? config.maxAttachmentTotalMb * 1024 * 1024 : 0) +
        1024 * 1024;

  const server = createServer(async (req, res) => {
    const startedAt = Date.now();
    const method = req.method ?? '?';
    let url: URL | undefined;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      url = undefined; // logging never affects serving; the 500 below matches today's behavior
    }
    const loggedPath = url ? redactPathForLog(url.pathname, url.searchParams) : '(unparsed)';
    const isApi = url !== undefined && url.pathname.startsWith('/api/');
    const record: RequestRecord = { status: 0, bytesOut: 0 };
    let bytesIn = 0;
    try {
      if (!url) throw new Error('unparseable request target');
      // Pre-router zone: nudge-token endpoint (unauthenticated by design —
      // loopback-bound server; counter + public shell version; reachable through
      // the relay harmlessly).
      if (url.pathname === '/api/v1/nudge-token') {
        sendJson(res, 200, {
          ok: true,
          n: eventHub.nudgeSeq(),
          shell: shellVersionReader.current(),
        }, record);
        return;
      }
      // ws-push cutover (2026-11-05): the SSE route is deleted. Change
      // notifications travel over /api/v1/ws only; a client on a dead or
      // absent socket falls back to the degraded POLL_MS cadence.
      // AI-227: /s/:token — the public share page shell. A static HTML file
      // (public/share.html); share.js does the actual fetch of
      // /api/v1/share/:token client-side. Matched before the generic static
      // dispatch below because share.html itself does not live at this path.
      if (/^\/s\/[A-Za-z0-9_-]+$/.test(url.pathname)) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' }, record);
          return;
        }
        const html = readFileSync(join(STATIC_ROOT, 'share.html'), 'utf8');
        sendHtml(res, 200, html, record);
        return;
      }
      // Raw-html frames (2026-09-14; ticketed 2026-11-23): frame-route.ts
      // decides. The address carries a content-bound frame ticket, never a
      // session — any request naming `token` is refused, permanently — and the
      // response sandboxes itself. Every non-serve outcome is the fixed notice
      // document, never JSON. Only the fetch-destination header is read: the
      // relay poller's Node fetch rewrites the fetch-mode header. ROUND 4
      // (U-EXFIL 2026-11-27): the WebRTC guard no longer rides the client
      // `d` — this mount passes the canonical guard text
      // (public/frame-guard.js, read ONCE at startup below) into the
      // decision, which injects it into the served document after ticket
      // verification.
      if (url.pathname === '/frames/raw') {
        const dest = req.headers['sec-fetch-dest'];
        const verdict = decideRawFrame({
          method: req.method ?? '',
          query: url.searchParams,
          secFetchDest: Array.isArray(dest) ? dest.join(', ') : dest,
          ticketKey: deriveFrameTicketKey(resolveJwtSecret()),
          nowSeconds: Math.floor(Date.now() / 1000),
          frameGuard: FRAME_GUARD_TEXT,
        });
        const frameBody = verdict.kind === 'serve' ? verdict.html : RAW_FRAME_REFUSAL_HTML;
        record.status = verdict.status;
        record.bytesOut = Buffer.byteLength(frameBody);
        res.writeHead(verdict.status, verdict.kind === 'serve' ? RAW_FRAME_SERVE_HEADERS : RAW_FRAME_REFUSAL_HEADERS);
        res.end(frameBody);
        return;
      }
      if (!url.pathname.startsWith('/api/')) {
        if (req.method === 'GET' || req.method === 'HEAD') {
          serveStatic(url.pathname, res, record);
        } else {
          sendJson(res, 405, { ok: false, error: 'method not allowed' }, record);
        }
        return;
      }
      const body = await readBody(req, bodyCap);
      if (body === null) {
        sendJson(res, 413, { ok: false, error: 'payload too large' }, record);
        return;
      }
      bytesIn = body.length;
      const apiReq: ApiRequest = {
        method: req.method ?? 'GET',
        pathname: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        body,
        remoteAddress: req.socket.remoteAddress ?? undefined,
      };
      const apiRes = await handle(apiReq);
      if (apiRes.file !== undefined) {
        sendFile(res, apiRes.file, record);
      } else if (apiRes.html !== undefined) {
        sendHtml(res, apiRes.status, apiRes.html, record);
      } else if (apiRes.buffer !== undefined) {
        sendBuffer(res, apiRes.status, apiRes.buffer, record);
      } else if (
        conditionalGetOn && method === 'GET' && apiRes.status === 200 &&
        apiRes.body !== null && apiRes.body !== undefined
      ) {
        const conditional = conditionalJson(apiRes.body, req.headers['if-none-match']);
        sendJsonPayload(res, conditional.status, conditional.payload, record, { etag: conditional.etag });
      } else {
        sendJson(res, apiRes.status, apiRes.body, record);
      }
    } catch {
      // Last-resort guard: the router maps its own errors; nothing should
      // reach here.
      sendJson(res, 500, { ok: false, error: 'internal error' }, record);
    } finally {
      logRequest({
        ts: new Date(startedAt).toISOString(),
        method,
        path: loggedPath,
        status: record.status,
        bytes_in: bytesIn,
        bytes_out: record.bytesOut,
        ms: Date.now() - startedAt,
        session_ok: isApi && record.status !== 401,
        host: req.headers.host ?? '',
        via: edgeFactsOf(req.headers).via,
      });
    }
  });

  // 127.0.0.1 ONLY (§6) — the tunnel dials it locally; never 0.0.0.0.
  server.listen(config.port, '127.0.0.1', () => {
    const inbox = splitTopicKey(config.inboxTopic);
    console.log(
      `voice-inbox: listening on 127.0.0.1:${config.port} (inbox topic ${config.inboxTopic}` +
        `${inbox ? `, chat ${inbox.chatId}` : ''})`
    );
    // Cloud-gateway WP-05 (contract 3): fire-and-forget descriptor publish
    // to the gateway — only when the gateway block exists AND publish is on.
    if (config.gateway && config.gateway.publish) startDescriptorPublish(config);
    // Warm the two System-surface reads that are slow when cold (measured
    // 19-29 s / 39 s on the first call after a restart) so the first Settings
    // or System open is not the one that pays for it.
    prewarmSystemStatus(REPO_ROOT);
    prewarmLaneRows();
  });

  // WS upgrade handler (ws-push SPEC §2.1.1): /api/v1/ws only, session auth
  // via ?token= (a browser socket client cannot set headers — the same
  // workaround the old event-stream route used). Logs status 101 on accept.
  server.on('upgrade', (request, socket, head) => {
    const startedAt = Date.now();
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== WS_PATH) {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get('token');
    if (token === null) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const tenant = authenticateSession(db, `Bearer ${token}`);
    if (!tenant) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const loggedPath = redactPathForLog(url.pathname, url.searchParams);
    const record: RequestRecord = { status: 0, bytesOut: 0 };
    wss.handleUpgrade(request, socket, head, (ws) => {
      record.status = 101;
      logRequest({
        ts: new Date(startedAt).toISOString(),
        method: 'GET',
        path: loggedPath,
        status: record.status,
        bytes_in: 0,
        bytes_out: record.bytesOut,
        ms: Date.now() - startedAt,
        session_ok: true,
        host: request.headers.host ?? '',
        via: edgeFactsOf(request.headers).via,
      });
      const off = eventHub.addClient((event) => {
        ws.send(JSON.stringify({ event }));
      });
      ws.on('close', off);
      ws.on('error', () => ws.terminate());
      ws.on('message', (m) => {
        if (String(m) === 'ping') ws.send('pong');
      });
      // Stale-shell replay (vi-7790f35108f8): one `reload` frame when the
      // client's declared shell is stale or absent for this session.
      if (shellNudge.shouldNudge(sha256Hex(token), url.searchParams.get('shell'))) {
        ws.send(JSON.stringify({ event: 'reload' }));
      }
    });
  });

  // Waiting sweep: press "Start now instead" for a WAITING follow-up whose
  // blocking work is already finished in the ledger (see waiting-sweep.ts).
  const secs = Number(process.env['PA_VOICE_INBOX_WAITING_AUTO_START_SECONDS']);
  const graceMs = Number.isInteger(secs) && secs > 0 ? secs * 1000 : WAITING_AUTO_START_GRACE_MS;
  const attempts = new Map<string, number>();
  let sweeping = false;
  const waitingSweepTimer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    runWaitingSweep(db, handle.startWaitingNow, new Date(), attempts, console.log, graceMs)
      .catch((e) => console.error('voice-inbox: waiting sweep failed:', e))
      .finally(() => {
        sweeping = false;
      });
  }, 10_000);
  waitingSweepTimer.unref();

  const shutdown = (signal: string) => {
    console.log(`voice-inbox: ${signal} — closing`);
    clearInterval(waitingSweepTimer);
    void channelEngine.stop();
    changeWatcher.stop();
    shellWatcher.stop();
    stepSnapshots.stop();
    stopDoctorWatcher();
    routeDeps.screencastStore?.stop();
    routeDeps.screencastInputStore?.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    // Idle keep-alive sockets must not hold the process open past 5 s.
    setTimeout(() => {
      db.close();
      process.exit(0);
    }, 5_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (e) => {
      console.error(e instanceof Error ? e.stack : String(e));
      process.exit(1);
    }
  );
}
