// Synchronous-fetch helper for the e2e test: post.mjs <url> <key> <method>, payload on stdin.
// Prints {"code":<status>,"body":<text>}. A connection failure exits non-zero.
import http from 'node:http';

const [url, key, method] = process.argv.slice(2);

// With no arguments (for example, picked up by test discovery) it does nothing.
if (url) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const payload = Buffer.concat(chunks);
  const headers = { 'x-mail-intake-key': key, connection: 'close' };
  if (payload.length) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = payload.length;
  }
  const req = http.request(url, { method: method.toUpperCase(), headers, timeout: 30000 }, (res) => {
    const out = [];
    res.on('data', (c) => out.push(c));
    res.on('end', () => {
      process.stdout.write(JSON.stringify({ code: res.statusCode, body: Buffer.concat(out).toString('utf8') }));
    });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (err) => {
    process.stderr.write(`connection failed: ${err.code || err.message}\n`);
    process.exitCode = 1;
  });
  req.end(payload);
}
