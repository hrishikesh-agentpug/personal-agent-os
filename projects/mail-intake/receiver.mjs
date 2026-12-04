// Local mail intake receiver: checks a secret key and stores each forwarded
// Gmail message as one JSON file. Node built-ins only.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_MAX_BODY_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_CONNECTIONS = 64;
const DEFAULT_NOISE_FLUSH_MS = 60000;
const PREFIX = '/mail-intake/';
const HEALTH_PATH = '/mail-intake/v1/health';
const MESSAGES_PATH = '/mail-intake/v1/messages';
const ID_PATTERN = /^[0-9a-f]{8,24}$/;
const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value, max) => typeof value === 'string' && value.length <= max;
const sha256 = (text) => crypto.createHash('sha256').update(text).digest();

/** Returns the message reduced to its known fields, or null if any rule fails. */
function validateMessage(input) {
  if (!isObject(input)) return null;
  const { id, threadId, receivedAt, from } = input;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  if (typeof threadId !== 'string' || !ID_PATTERN.test(threadId)) return null;
  if (typeof receivedAt !== 'string' || !Number.isFinite(Date.parse(receivedAt))) return null;
  if (!isString(from, 4000)) return null;
  const out = { id, threadId, receivedAt, from };

  const optionalStrings = {
    to: 4000, cc: 4000, replyTo: 4000, subject: 2000,
    plainBody: 2_000_000, htmlBody: 5_000_000, rfc822MessageId: 1000,
  };
  for (const [field, max] of Object.entries(optionalStrings)) {
    if (input[field] === undefined) continue;
    if (!isString(input[field], max)) return null;
    out[field] = input[field];
  }

  const { labels, attachments } = input;
  if (labels !== undefined) {
    if (!Array.isArray(labels) || labels.length > 50 || !labels.every((l) => isString(l, 200))) return null;
    out.labels = labels;
  }
  if (attachments !== undefined) {
    if (!Array.isArray(attachments) || attachments.length > 100) return null;
    const valid = attachments.every((a) => isObject(a) && isString(a.name, 500)
      && isString(a.contentType, 200) && Number.isInteger(a.size) && a.size >= 0);
    if (!valid) return null;
    out.attachments = attachments.map(({ name, contentType, size }) => ({ name, contentType, size }));
  }
  return out;
}

/** Writes one message; returns false if it was already stored. */
function storeMessage(messagesDir, message) {
  const when = new Date(message.receivedAt);
  const dir = path.join(
    messagesDir,
    String(when.getUTCFullYear()).padStart(4, '0'),
    String(when.getUTCMonth() + 1).padStart(2, '0'),
  );
  const file = path.join(dir, `${message.id}.json`);
  if (fs.existsSync(file)) return false;
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...message, storedAt: new Date().toISOString() }, null, 2));
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return true;
}

function countStored(messagesDir) {
  if (!fs.existsSync(messagesDir)) return 0;
  return fs.readdirSync(messagesDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json')).length;
}

/** Builds the receiver as an http.Server that is not yet listening. */
export function createReceiver({
  home, key, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, maxLogBytes = DEFAULT_MAX_LOG_BYTES,
  maxConnections = DEFAULT_MAX_CONNECTIONS, noiseFlushMs = DEFAULT_NOISE_FLUSH_MS,
}) {
  if (!home || !key) throw new Error('mail-intake: home and key are required');
  const messagesDir = path.join(home, 'mail-intake', 'messages');
  const logDir = path.join(home, 'mail-intake', 'logs');
  const keyHash = sha256(key);

  const logFile = path.join(logDir, 'receiver.log');
  // Bytes in receiver.log: one statSync at the first write, then tracked.
  let logBytes = null;

  function writeLine(line) {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      if (logBytes === null) {
        try {
          logBytes = fs.statSync(logFile).size;
        } catch {
          logBytes = 0;
        }
      }
      const size = Buffer.byteLength(line);
      if (logBytes > 0 && logBytes + size > maxLogBytes) {
        // Keep exactly one rotated file. If the rotation fails (receiver.log.1
        // held open, or receiver.log deleted under us), truncate instead, so the
        // log stays bounded and logging does not stop for good.
        try {
          fs.rmSync(`${logFile}.1`, { force: true });
          fs.renameSync(logFile, `${logFile}.1`);
        } catch (err) {
          if (err.code !== 'ENOENT') {
            process.stderr.write(`mail-intake: cannot rotate log: ${err.code || err.message}\n`);
            fs.truncateSync(logFile, 0);
          }
        }
        logBytes = 0;
      }
      fs.appendFileSync(logFile, line);
      logBytes += size;
    } catch (err) {
      process.stderr.write(`mail-intake: cannot write log: ${err.code || err.message}\n`);
    }
  }

  function log(method, urlPath, status, stored, duplicate) {
    // The path is caller-controlled: bound it and never let the key through.
    const safePath = urlPath.replaceAll(key, '[redacted]').slice(0, 200);
    writeLine(`${new Date().toISOString()} ${method} ${safePath} ${status} stored=${stored} duplicate=${duplicate}\n`);
  }

  // Unauthenticated noise is counted, not logged per request.
  const noise = { 401: 0, 404: 0, clientError: 0 };
  function flushNoise() {
    if (noise[401] + noise[404] + noise.clientError === 0) return;
    writeLine(`${new Date().toISOString()} unauthenticated 401=${noise[401]} 404=${noise[404]} clientError=${noise.clientError}\n`);
    noise[401] = 0;
    noise[404] = 0;
    noise.clientError = 0;
  }

  function handle(req, res) {
    const urlPath = req.url.split('?')[0];
    let replied = false;

    function reply(status, body, extraHeaders = {}) {
      if (replied) return;
      replied = true;
      // Logged before responding, so the line exists once the caller has the answer.
      if (status === 401 || (status === 404 && !urlPath.startsWith(PREFIX))) {
        noise[status]++;
        // Close after the answer: an unauthenticated caller must not keep the
        // connection slot open by dribbling a body Node would otherwise drain.
        extraHeaders = { ...extraHeaders, connection: 'close' };
      } else log(req.method, urlPath, status, body.stored?.length ?? 0, body.duplicate?.length ?? 0);
      res.writeHead(status, { ...JSON_HEADERS, ...extraHeaders });
      res.end(JSON.stringify(body));
    }

    function guard(work) {
      try {
        work();
      } catch (err) {
        process.stderr.write(`mail-intake: request failed: ${err.code || err.name}\n`);
        reply(500, { ok: false });
      }
    }

    req.on('error', () => {});

    guard(() => {
      if (!urlPath.startsWith(PREFIX)) return reply(404, { ok: false });

      const provided = req.headers['x-mail-intake-key'];
      if (typeof provided !== 'string' || !crypto.timingSafeEqual(sha256(provided), keyHash)) {
        return reply(401, { ok: false });
      }

      if (urlPath === HEALTH_PATH && req.method === 'GET') {
        return reply(200, { ok: true, stored: countStored(messagesDir) });
      }
      if (urlPath !== MESSAGES_PATH || req.method !== 'POST') {
        const known = urlPath === HEALTH_PATH || urlPath === MESSAGES_PATH;
        return reply(known ? 405 : 404, { ok: false });
      }

      if (!(req.headers['content-type'] || '').startsWith('application/json')) {
        return reply(415, { ok: false });
      }
      receiveBody();
    });

    function receiveBody() {
      const chunks = [];
      let size = 0;
      res.on('close', () => {
        // The caller went away mid-upload; 499 marks that in the log.
        if (!replied) log(req.method, urlPath, 499, 0, 0);
      });

      function onData(chunk) {
        size += chunk.length;
        if (size <= maxBodyBytes) {
          chunks.push(chunk);
          return;
        }
        // Stop reading: answer, then drop the rest of the upload.
        req.off('data', onData);
        req.off('end', onEnd);
        req.pause();
        chunks.length = 0;
        res.once('finish', () => setImmediate(() => req.destroy()));
        reply(413, { ok: false, error: 'too large' }, { connection: 'close' });
      }

      function onEnd() {
        guard(() => {
          let payload;
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return reply(400, { ok: false, error: 'bad json' });
          }
          const list = payload?.messages;
          if (payload?.v !== 1 || !Array.isArray(list) || list.length < 1 || list.length > 50) {
            return reply(400, { ok: false, error: 'invalid payload' });
          }
          // Validate every message before writing any.
          const messages = [];
          for (let index = 0; index < list.length; index++) {
            const message = validateMessage(list[index]);
            if (!message) return reply(400, { ok: false, error: 'invalid message', index });
            messages.push(message);
          }
          const stored = [];
          const duplicate = [];
          for (const message of messages) {
            (storeMessage(messagesDir, message) ? stored : duplicate).push(message.id);
          }
          return reply(200, { ok: true, stored, duplicate });
        });
      }

      req.on('data', onData);
      req.on('end', onEnd);
    }
  }

  // Node enforces headersTimeout/requestTimeout only on this sweep (default 30 s),
  // so a stalled-header connection would otherwise hold its slot up to 50 s.
  const server = http.createServer({ connectionsCheckingInterval: 5000 }, handle);
  server.requestTimeout = 60000;
  server.headersTimeout = 20000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = maxConnections;
  const noiseTimer = setInterval(flushNoise, noiseFlushMs);
  noiseTimer.unref();
  server.on('close', () => clearInterval(noiseTimer));

  // Requests Node rejects before they reach the handler still get a JSON answer.
  server.on('clientError', (err, socket) => {
    if (!socket.writable || socket._httpMessage?.headersSent) {
      socket.destroy();
      return;
    }
    const status = err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : err.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
    noise.clientError++;
    const body = '{"ok":false}';
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\ncontent-type: application/json\r\n`
      + `cache-control: no-store\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
  });

  return server;
}

function main() {
  const home = process.env.PA_HOME || path.join(os.homedir(), '.pa');
  const dir = path.join(home, 'mail-intake');
  let key = '';
  try {
    key = fs.readFileSync(path.join(dir, 'key'), 'utf8').trim();
  } catch {
    // Reported below.
  }
  if (!/^[0-9a-f]{64}$/.test(key)) {
    process.stderr.write('mail-intake: key missing or invalid\n');
    process.exit(2);
  }

  const server = createReceiver({ home, key });
  server.on('error', (err) => {
    process.stderr.write(`mail-intake: server error: ${err.code || err.message}\n`);
    process.exit(1);
  });
  server.listen(Number(process.env.MAIL_INTAKE_PORT || '8790'), '127.0.0.1', () => {
    const { port } = server.address();
    fs.writeFileSync(path.join(dir, 'receiver.lock'), JSON.stringify({ pid: process.pid, ts: Date.now(), port }));
    process.stdout.write(`mail-intake listening ${port}\n`);
  });
}

// Compares real paths, case-insensitively: Node resolves junctions and symlinks
// for the module path but not for argv, and launchers differ in casing.
function isMain() {
  if (!process.argv[1]) return false;
  const real = (file) => {
    try {
      return fs.realpathSync(file).toLowerCase();
    } catch {
      return null;
    }
  };
  return real(process.argv[1]) === real(import.meta.filename);
}

if (isMain()) main();
