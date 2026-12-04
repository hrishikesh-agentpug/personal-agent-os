#!/usr/bin/env node
/**
 * Live screencast bridge (AI-246 WP-C) — the zero-dep sidecar a WORKER spawns
 * when the operator should watch the headed Chrome a browser-session dispatch
 * is driving:
 *
 *   node scripts/screencast_bridge.mjs --task <vi-id>
 *     [--cdp-port <p>] [--vi-port <p>] [--quality 60]
 *     [--max-width 1024] [--max-height 768] [--fps 10] [--target-id <id>]
 *     [--also-task <vi-id>]...
 *
 * It opens a WebSocket to a Chrome DevTools Protocol page target, starts
 * Page.startScreencast (jpeg), and POSTs each kept frame to the voice-inbox
 * ingest endpoint:
 *
 *   POST http://127.0.0.1:<vi-port>/api/v1/live/<task>/frame
 *     Authorization: Bearer $PA_SCREENCAST_INGEST_TOKEN
 *     content-type: image/jpeg — body = raw JPEG bytes
 *
 * It also long-polls the input endpoint and injects each queued operator
 * command over the SAME CDP socket (Input/Page/Runtime methods, ids >= 100;
 * taps are real mouse events, which reach cross-origin iframes):
 *
 *   GET http://127.0.0.1:<vi-port>/api/v1/live/<task>/input?since=<seq>
 *     Authorization: Bearer $PA_SCREENCAST_INGEST_TOKEN
 *
 * A 404/503 means the server has no input endpoint — the loop exits quietly
 * and screencast continues; a 401 is fatal (bad token).
 *
 * --also-task <id> (repeatable) survives task churn: each new operator message
 * creates a NEW task in the same conversation and cancels the previous one,
 * but the app's live pane may keep POSTing input to the OLD task id for a
 * while. For every --also-task id the bridge long-polls that task's input
 * endpoint too (own seq cursor, same token) and injects over the same CDP
 * socket through the same serialised injector, so commands from different
 * tasks never interleave. Frames still post to --task only. A 404/503 for an
 * extra id quietly drops just that id; a 401 stays fatal.
 *
 * Env: PA_BROWSER_CDP_PORT (default 9222, else config.yaml cdp_port),
 * VOICE_INBOX_PORT (else the `port:` key inside config.yaml's `voice_inbox:`
 * block — readVoiceInboxPort, twin of server-lifecycle.psm1
 * Get-VoiceInboxPort — else 8787), PA_SCREENCAST_INGEST_TOKEN (REQUIRED — PA injects
 * it into browser-session dispatches; when the env is absent the bridge
 * falls back to screencast_ingest_token in ~/.pa/config.yaml).
 *
 * Frames are sensitive by design: decoded, throttled (DROPPED past --fps,
 * never queued), POSTed, forgotten — nothing is ever written to disk.
 * SIGINT/SIGTERM sends Page.stopScreencast, closes the socket, best-effort
 * DELETEs the live entry, and exits 0. A fatal error prints one
 * {"ok":false,"error":...} JSON line to stderr, best-effort DELETEs, exit 1.
 * Zero npm deps — Node 22 global WebSocket + fetch + Buffer only.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lookup as dnsLookup } from 'node:dns/promises';

const USAGE =
  'usage: screencast_bridge.mjs --task <vi-id> [--cdp-port N] [--vi-port N] ' +
  '[--quality 60] [--max-width 1024] [--max-height 768] [--fps 10] [--target-id <id>] ' +
  '[--also-task <vi-id>]...';

// Member capabilities wave (2026-11-30): the one plain member refusal (text
// twin of pa member-gate.ts MEMBER_REFUSAL_TEXT).
export const MEMBER_BRIDGE_REFUSAL = "That isn't available from this account.";

export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      if (key !== 'also-task') args[key] = true; // a bare --also-task carries no id
    } else {
      if (key === 'also-task') (args[key] ||= []).push(next); // repeatable
      else args[key] = next;
      i++;
    }
  }
  return args;
}

function pickNumber(argVal, envVal, dflt, name, integer) {
  const raw = argVal !== undefined && argVal !== true ? argVal : envVal !== undefined ? envVal : dflt;
  const n = Number(raw);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) {
    throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} (got "${raw}")`);
  }
  return n;
}

// Config fallback (AI-246 v4 WP-C): a task-lane worker does not get the
// bridge env injected by `pa run`, so when an env var is absent the bridge
// flat-scans $PA_HOME/config.yaml (or ~/.pa/config.yaml) for the documented
// keys. Raw string scan, no YAML parser — `screencast_ingest_token` and
// `cdp_port` are unique keys anywhere in the file, so a line matching
// `<key>:` (any indentation, inside any block) is unambiguous. A bare
// `port:` is NOT unique (spec S4), so the VI port is never looked up here; readVoiceInboxPort reads it block-scoped.
// The config is operator-owned YAML; values are hex strings or integers,
// possibly quoted (`key: "hex-token"` is legal YAML) — a real YAML parser
// strips those quotes, so a matching pair is stripped here too or the value
// reaches the wire still wearing them (the 2026-09-24 401: Bearer "hex…"
// with literal quotes vs the server's unquoted token).
// Any failure — missing file, missing key, unreadable file — returns
// undefined and the caller falls through to its default or the fatal.
export function readConfigKey(key, env = process.env) {
  const paHome = env.PA_HOME || join(homedir(), '.pa');
  let text;
  try {
    text = readFileSync(join(paHome, 'config.yaml'), 'utf8');
  } catch {
    return undefined;
  }
  const m = text.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, 'm'));
  if (!m) return undefined;
  const raw = m[1];
  const q = raw[0];
  if ((q === '"' || q === "'") && raw.length >= 2 && raw.endsWith(q)) {
    return raw.slice(1, -1);
  }
  return raw;
}

/** Block-scoped twin of server-lifecycle.psm1's Get-VoiceInboxPort
 *  (family own-account wave, 2026-12-01): the `port:` key INSIDE the
 *  top-level `voice_inbox:` block — the exact value the server launcher binds.
 *  The flat readConfigKey scan above stays off `port:` (not unique in the file).
 *  Undefined on any failure.
 */
export function readVoiceInboxPort(env = process.env) {
  const paHome = env.PA_HOME || join(homedir(), '.pa');
  let text;
  try {
    text = readFileSync(join(paHome, 'config.yaml'), 'utf8');
  } catch {
    return undefined;
  }
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^voice_inbox:\s*$/.test(line)) { inBlock = true; continue; }
    if (!inBlock) continue;
    if (/^\S/.test(line)) break;
    const m = line.match(/^\s+port:\s*(\d+)\s*$/);
    if (m && Number(m[1]) > 0) return m[1];
  }
  return undefined;
}

export function resolveConfig(args, env = process.env) {
  const task = typeof args.task === 'string' && args.task.length > 0 ? args.task : null;
  if (!task) throw new Error(`--task is required. ${USAGE}`);
  const member = env.PA_WORKER_TENANT_ROLE === 'member';
  const token = (member ? undefined : env.PA_SCREENCAST_INGEST_TOKEN) ?? readConfigKey('screencast_ingest_token', env);
  if (!token) {
    throw new Error(
      'PA_SCREENCAST_INGEST_TOKEN is not set and ~/.pa/config.yaml has no ' +
        'screencast_ingest_token — PA injects the env into browser-session ' +
        'dispatches and the bridge falls back to the config key; without ' +
        'either, the ingest endpoint refuses every frame.'
    );
  }
  const cdpPort = pickNumber(
    args['cdp-port'],
    (member ? undefined : env.PA_BROWSER_CDP_PORT) ?? readConfigKey('cdp_port', env),
    9222,
    '--cdp-port',
    true
  );
  // Member: env is member-controllable (quote-split defeats a command-text
  // fence), so the VI port is fixed — the operator's ingest token rides it.
  const viPort = pickNumber(args['vi-port'], member ? undefined : (env.VOICE_INBOX_PORT ?? readVoiceInboxPort(env)), 8787, '--vi-port', true);
  for (const [name, p] of [['--cdp-port', cdpPort], ['--vi-port', viPort]]) {
    if (p < 1 || p > 65535) throw new Error(`${name} must be 1..65535 (got ${p})`);
  }
  const quality = pickNumber(args.quality, undefined, 60, '--quality', true);
  if (quality < 0 || quality > 100) throw new Error(`--quality must be 0..100 (got ${quality})`);
  const maxWidth = pickNumber(args['max-width'], undefined, 1024, '--max-width', true);
  const maxHeight = pickNumber(args['max-height'], undefined, 768, '--max-height', true);
  if (maxWidth < 1 || maxHeight < 1) throw new Error('--max-width/--max-height must be positive');
  const fps = pickNumber(args.fps, undefined, 10, '--fps', false);
  if (!(fps > 0)) throw new Error(`--fps must be > 0 (got ${args.fps})`);
  const alsoTasks = [];
  for (const id of Array.isArray(args['also-task']) ? args['also-task'] : []) {
    if (typeof id === 'string' && id.length > 0 && id !== task && !alsoTasks.includes(id)) alsoTasks.push(id);
  }
  // Member capabilities wave (2026-11-30): the shared Chrome also holds other
  // accounts' tabs and the ingest is not tenant-scoped, so a member streams
  // only into the tasks her dispatch serves and only the tab she names
  // (tab-follow takes the newest page browser-wide and stays off for her).
  if (member) {
    // The bridge POSTs the operator's ingest token to 127.0.0.1:<viPort>; a
    // member-chosen port would let her point it at her own listener. Ports
    // come only from the dispatcher-set env (fenced by the hook).
    if (args['vi-port'] !== undefined || args['cdp-port'] !== undefined) throw new Error(MEMBER_BRIDGE_REFUSAL);
    const own =String(env.PA_VOICE_INBOX_TASK_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (![task, ...alsoTasks].every((id) => own.includes(id))) throw new Error(MEMBER_BRIDGE_REFUSAL);
    if (typeof args['target-id'] !== 'string' || args['target-id'].length === 0) throw new Error(MEMBER_BRIDGE_REFUSAL);
  }
  return {
    task,
    alsoTasks,
    token,
    cdpPort,
    viPort,
    quality,
    maxWidth,
    maxHeight,
    fps,
    targetId: typeof args['target-id'] === 'string' ? args['target-id'] : undefined,
    member,
  };
}

// Member request fence (2026-12-01). The first-URL check in routes-live.ts
// (memberNavigateAllowed) cannot see redirects, links or JS navigation, so on a
// MEMBER's target the bridge intercepts every Document request over CDP Fetch
// and fails any that targets a local/private host. The host rules below are a
// REPLICA of memberNavigateAllowed / memberHostBlocked in src/routes-live.ts
// (a standalone .mjs cannot import the TS module); keep the two in step.
// Known limit: DNS is resolved here and again by Chrome (rebinding window).

/** True when a bare IP literal (no brackets) is loopback/private/link-local/
 *  CGNAT/unspecified/IPv6-local. */
export function ipLiteralBlocked(addr) {
  const a = String(addr).toLowerCase();
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (m) {
    const o1 = Number(m[1]);
    const o2 = Number(m[2]);
    if (o1 === 0 || o1 === 10 || o1 === 127) return true;
    if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;
    if (o1 === 169 && o2 === 254) return true;
    if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
    if (o1 === 192 && o2 === 168) return true;
    return false;
  }
  if (!a.includes(':')) return false;
  const v6 = a.split('%')[0];
  if (v6 === '::' || v6 === '::1') return true;
  if (v6.startsWith('::ffff:')) return true; // IPv4-mapped
  if (/^::(\d+\.\d+\.\d+\.\d+|[0-9a-f]{1,4}(:[0-9a-f]{1,4})?)$/.test(v6)) return true; // IPv4-compatible ::/96
  if (/^f[cd][0-9a-f]{0,2}:/.test(v6)) return true; // fc00::/7
  if (/^fe[89ab][0-9a-f]?:/.test(v6)) return true; // fe80::/10
  if (/^fe[c-f][0-9a-f]?:/.test(v6)) return true; // fec0::/10 (deprecated site-local)
  return false;
}

/** Static host-name rules (no DNS). hostname as in URL.hostname. */
export function memberHostBlocked(hostname) {
  let host = String(hostname).toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) return ipLiteralBlocked(host.slice(1, -1));
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (host.length === 0) return true;
  if (host === 'localhost') return true;
  for (const suf of ['.localhost', '.local', '.lan', '.internal', '.home.arpa']) {
    if (host.endsWith(suf)) return true;
  }
  if (!host.includes('.')) return true;
  return ipLiteralBlocked(host);
}

const MEMBER_DNS_TIMEOUT_MS = 2000;

/** Decision for one Document request URL. lookupFn(host, {all:true}) →
 *  [{address}]; a lookup failure/timeout allows (Chrome fails it anyway). */
export async function memberRequestAllowed(url, lookupFn = dnsLookup) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (memberHostBlocked(u.hostname)) return false;
  if (u.hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)) return true; // literal, already vetted
  let addrs;
  let timer;
  try {
    addrs = await Promise.race([
      lookupFn(u.hostname.replace(/\.+$/, ''), { all: true }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('dns timeout')), MEMBER_DNS_TIMEOUT_MS); }),
    ]);
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
  const list = Array.isArray(addrs) ? addrs : addrs ? [addrs] : [];
  return !list.some((r) => ipLiteralBlocked(r && r.address));
}

/** Member request interceptor over one target's CDP socket. send(msg) writes a
 *  JSON-able CDP message; nextId() yields fresh ids (>=100 so a failed
 *  response is non-fatal). Operator mode (member false): enable() and
 *  onMessage() are no-ops, so behaviour is unchanged. */
export function createRequestInterceptor({ member, send, nextId, lookupFn = dnsLookup }) {
  const self = {
    enableId: undefined,
    enable() {
      if (!member) return;
      self.enableId = nextId();
      send({
        id: self.enableId,
        method: 'Fetch.enable',
        params: { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] },
      });
    },
    /** Returns true when msg was a Fetch.requestPaused it took ownership of. */
    onMessage(msg) {
      if (!member || msg.method !== 'Fetch.requestPaused') return false;
      const params = msg.params || {};
      const requestId = params.requestId;
      void (async () => {
        let allowed = false; // fail closed on any internal error
        try {
          allowed = await memberRequestAllowed(params.request && params.request.url, lookupFn);
        } catch {
          allowed = false;
        }
        try {
          if (allowed) send({ id: nextId(), method: 'Fetch.continueRequest', params: { requestId } });
          else send({ id: nextId(), method: 'Fetch.failRequest', params: { requestId, errorReason: 'BlockedByClient' } });
        } catch {
          // socket mid-close — the shutdown path owns the exit
        }
      })();
      return true;
    },
  };
  return self;
}

// Tab-follow decision for a fresh CDP /json target list. pinnedId (--target-id)
// never follows. Otherwise: top page target already attached → stay; a different
// page target is newest, or the attached one is gone → switch to it.
export function tabFollowDecision(targets, currentTargetId, pinnedId) {
  if (!Array.isArray(targets)) throw new Error('CDP /json did not return a target list');
  if (pinnedId) return { action: 'stay' };
  const topPage = targets.find((t) => t && t.type === 'page');
  if (!topPage) throw new Error('no page target on the CDP endpoint — is a tab open?');
  if (typeof topPage.webSocketDebuggerUrl !== 'string' || !topPage.webSocketDebuggerUrl) {
    throw new Error(
      `CDP target ${topPage.id || '(no id)'} has no webSocketDebuggerUrl — ` +
        'a debugger may already be attached'
    );
  }
  if (currentTargetId === topPage.id) return { action: 'stay' };
  return { action: 'switch', target: topPage };
}

// CDP /json lists page targets in recency order, so the first type:"page" is
// the most recently active tab.
export function pickTarget(targets, targetId) {
  if (!Array.isArray(targets)) throw new Error('CDP /json did not return a target list');
  const target = targetId
    ? targets.find((t) => t && t.id === targetId)
    : targets.find((t) => t && t.type === 'page');
  if (!target) {
    throw new Error(
      targetId
        ? `no CDP target with id "${targetId}" (${targets.length} targets listed)`
        : 'no page target on the CDP endpoint — is a tab open?'
    );
  }
  if (typeof target.webSocketDebuggerUrl !== 'string' || !target.webSocketDebuggerUrl) {
    throw new Error(
      `CDP target ${target.id || '(no id)'} has no webSocketDebuggerUrl — ` +
        'a debugger may already be attached'
    );
  }
  return target;
}

// Throttle by DROPPING: a frame is kept only when at least 1/fps has elapsed
// since the last POST attempt. lastPostAtMs=0 (never posted) always keeps.
export function shouldSendFrame(lastPostAtMs, nowMs, fps) {
  return nowMs - lastPostAtMs >= 1000 / fps;
}

// Keepalive decision (AI-246 follow-up): while the stream is starved (no
// screencastFrame for longer than thresholdMs — static page or occluded
// window) re-POST the last kept frame so the store TTL never evicts the
// pane; when NO frame has ever arrived (occluded at launch) take a
// Page.captureScreenshot instead to seed it. A non-open socket means the
// bridge is dying — the zombie-WS guard owns that exit, so do nothing here.
export function shouldKeepalive(lastFrameAtMs, nowMs, thresholdMs, hasLastFrame, wsOpen) {
  if (!wsOpen) return 'none';
  if (nowMs - lastFrameAtMs <= thresholdMs) return 'none';
  return hasLastFrame ? 'repost' : 'screenshot';
}

export function decodeFrameData(data) {
  return Buffer.from(String(data ?? ''), 'base64');
}

// {width, height} of a JPEG from its first SOF marker; undefined when the
// buffer is not a parseable JPEG (a PNG, a truncated frame).
export function jpegDimensions(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let pos = 2;
  while (pos + 9 < buf.length) {
    if (buf[pos] !== 0xff) { pos++; continue; }
    const marker = buf[pos + 1];
    if (marker === 0xff) { pos++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; }
    const len = buf.readUInt16BE(pos + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(pos + 5), width: buf.readUInt16BE(pos + 7) };
    }
    pos += 2 + len;
  }
  return undefined;
}

// CSS px per frame px for one frame: the screencast metadata's
// deviceWidth/deviceHeight is the page's CSS viewport, the JPEG is whatever
// size Chrome rendered it at (capped by --max-width/--max-height, or in device
// px for a screenshot). Anything unusable degrades to 1:1 — the old behaviour.
export function frameCssScale(metadata, dims) {
  const dw = Number(metadata && metadata.deviceWidth);
  const dh = Number(metadata && metadata.deviceHeight);
  if (!dims || !(dw > 0) || !(dh > 0) || !(dims.width > 0) || !(dims.height > 0)) return { x: 1, y: 1 };
  return { x: dw / dims.width, y: dh / dims.height };
}

// Maps an operator command from frame-pixel space to CSS-pixel space: the
// point (x, y) and, for scroll, the deltas. Commands without a point pass
// through untouched; the input object is never mutated.
export function scaleInputCommand(cmd, scale) {
  if (!cmd || typeof cmd !== 'object' || !scale) return cmd;
  if (scale.x === 1 && scale.y === 1) return cmd;
  const out = { ...cmd };
  if (Number.isFinite(cmd.x)) out.x = cmd.x * scale.x;
  if (Number.isFinite(cmd.y)) out.y = cmd.y * scale.y;
  if (cmd.type === 'scroll') {
    if (Number.isFinite(cmd.deltaX)) out.deltaX = cmd.deltaX * scale.x;
    if (Number.isFinite(cmd.deltaY)) out.deltaY = cmd.deltaY * scale.y;
  }
  return out;
}

// The ack carries no id — Chrome stops sending frames entirely if an ack is
// missed, so this goes out for EVERY screencastFrame, kept or dropped.
export function screencastAckMessage(sessionId) {
  return { method: 'Page.screencastFrameAck', params: { sessionId } };
}

export function startScreencastMessage(id, { quality, maxWidth, maxHeight }) {
  return {
    id,
    method: 'Page.startScreencast',
    params: { format: 'jpeg', quality, maxWidth, maxHeight },
  };
}

export function frameUrl(cfg) {
  return `http://127.0.0.1:${cfg.viPort}/api/v1/live/${encodeURIComponent(cfg.task)}/frame`;
}

export function liveUrl(cfg) {
  return `http://127.0.0.1:${cfg.viPort}/api/v1/live/${encodeURIComponent(cfg.task)}`;
}

// Touch emulation is intentionally NOT enabled: Input.dispatchMouseEvent hangs
// while it is on (see mouse() in injectCommandMessages). Kept as an empty list
// so main() needs no change.
export function emulationEnableMessages() {
  return [];
}

export function inputPollUrl(cfg, since, taskId = cfg.task) {
  return `http://127.0.0.1:${cfg.viPort}/api/v1/live/${encodeURIComponent(taskId)}/input?since=${since}`;
}

// body may be raw JSON text, an already-parsed object, or empty (204 / no
// body). Anything unreadable degrades to "nothing new" — never throws.
export function parseInputPollResponse(body, since = 0) {
  const empty = { cmds: [], maxSeq: since };
  if (body === null || body === undefined || body === '') return empty;
  let obj = body;
  if (typeof body === 'string') {
    try {
      obj = JSON.parse(body);
    } catch {
      return empty;
    }
  }
  if (!obj || typeof obj !== 'object') return empty;
  const cmds = Array.isArray(obj.cmds) ? obj.cmds : [];
  if (Number.isFinite(obj.maxSeq)) return { cmds, maxSeq: obj.maxSeq };
  let maxSeq = since;
  for (const c of cmds) {
    if (c && Number.isFinite(c.seq) && c.seq > maxSeq) maxSeq = c.seq;
  }
  return { cmds, maxSeq };
}

const MODIFIER_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

// CDP takes modifiers as a bitmask (Alt=1 Ctrl=2 Meta=4 Shift=8); the wire
// schema sends a name list.
function modifierBits(mods) {
  if (Number.isFinite(mods)) return mods;
  if (!Array.isArray(mods)) return 0;
  let bits = 0;
  for (const m of mods) bits |= MODIFIER_BITS[String(m).toLowerCase()] || 0;
  return bits;
}

// Maps one queued operator command to the CDP wire messages that inject it.
// ids are handed out sequentially from idStart (main uses 100+; 1-5 are
// screencast/emulation). `awaits` lists the {id, method} responses the sender
// should wait for; an entry may carry sleepAfterMs — sleep that long AFTER
// its response arrives (longpress holds the press before the release).
// Unknown command shapes map to nothing — the caller logs and skips them.
export function injectCommandMessages(cmd, idStart) {
  const empty = { messages: [], awaits: [] };
  if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') return empty;
  let id = idStart;
  const msg = (method, params) => ({ id: id++, method, params });
  const single = (method, params) => {
    const m = msg(method, params);
    return { messages: [m], awaits: [{ id: m.id, method }] };
  };
  // Taps use real mouse events: touch-emulated taps never reach cross-origin
  // iframes (reCAPTCHA), and dispatchMouseEvent hangs while touch emulation is
  // on. Measured 2026-10-14 Chrome 154: works in foreground and minimized.
  const mouse = (type, extra) =>
    msg('Input.dispatchMouseEvent', { type, x: cmd.x, y: cmd.y, button: 'left', ...extra });
  const tapPair = (clickCount) => [
    mouse('mousePressed', { buttons: 1, clickCount }),
    mouse('mouseReleased', { buttons: 0, clickCount }),
  ];
  switch (cmd.type) {
    case 'tap': {
      const [pressed, released] = tapPair(1);
      return { messages: [pressed, released], awaits: [{ id: released.id, method: released.method }] };
    }
    case 'doubletap': {
      const [p1, r1] = tapPair(1);
      const [p2, r2] = tapPair(2);
      return { messages: [p1, r1, p2, r2], awaits: [{ id: r2.id, method: r2.method }] };
    }
    case 'longpress': {
      const [pressed, released] = tapPair(1);
      return {
        messages: [pressed, released],
        awaits: [
          { id: pressed.id, method: pressed.method, sleepAfterMs: Number(cmd.durationMs) || 0 },
          { id: released.id, method: released.method },
        ],
      };
    }
    case 'dragstart': {
      // Real mouse events required — touch-emulated events never reach cross-origin iframes
      const pressed = mouse('mousePressed', { buttons: 1, clickCount: 1 });
      return { messages: [pressed], awaits: [{ id: pressed.id, method: pressed.method }] };
    }
    case 'dragmove': {
      const moved = mouse('mouseMoved', { buttons: 1 });
      return { messages: [moved], awaits: [{ id: moved.id, method: 'Input.dispatchMouseEvent', timeoutMs: 3000 }] };
    }
    case 'dragend': {
      const released = mouse('mouseReleased', { buttons: 0, clickCount: 1 });
      return { messages: [released], awaits: [{ id: released.id, method: released.method }] };
    }
    case 'scroll': {
      // Primary: Input.dispatchMouseEvent type mouseWheel — works across iframes
      // because Chrome routes by hit test. Fallback: Runtime.evaluate (the old
      // path) if the wheel message times out. The old "mouseWheel hangs" comment
      // was measured on Chrome 151 backgrounded; re-measured on Chrome 154
      // headed and works. The injectOneCommand timeout bounds the await so a
      // hang cannot freeze later commands.
      const dx = Number(cmd.deltaX) || 0;
      const dy = Number(cmd.deltaY) || 0;
      const sx = Number(cmd.x) || 0;
      const sy = Number(cmd.y) || 0;
      const wheelMsg = msg('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: sx,
        y: sy,
        deltaX: dx,
        deltaY: dy,
        button: 'none',
        buttons: 0,
      });
      const fallbackExpr = `(function(x,y,dx,dy){var el=document.elementFromPoint(x,y);while(el){var s=getComputedStyle(el);if((s.overflowY==='auto'||s.overflowY==='scroll')&&el.scrollHeight>el.clientHeight){el.scrollBy(dx,dy);return true}el=el.parentElement}window.scrollBy(dx,dy);return false})(${sx},${sy},${dx},${dy})`;
      const fallbackMsg = msg('Runtime.evaluate', { expression: fallbackExpr });
      return {
        messages: [wheelMsg],
        awaits: [{ id: wheelMsg.id, method: 'Input.dispatchMouseEvent', timeoutMs: 3000 }],
        fallback: { messages: [fallbackMsg], awaits: [{ id: fallbackMsg.id, method: 'Runtime.evaluate' }] },
      };
    }
    case 'pinch': {
      // synthesizePinchGesture fails "Position out of bounds" on desktop
      // Chrome 151 — it requires a real touchscreen. Use two dispatchTouchEvent
      // fingers instead: touchStart at distance d, touchMove to d*scaleFactor,
      // touchEnd. scaleFactor>1 = zoom in (fingers apart), <1 = zoom out.
      const px = Number(cmd.x) || 0;
      const py = Number(cmd.y) || 0;
      const sf = Number(cmd.scaleFactor) || 1;
      const d = 40; // initial finger distance in px
      const half = d / 2;
      const endHalf = half * sf;
      const start = msg('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [
          { x: px - half, y: py, id: 0 },
          { x: px + half, y: py, id: 1 },
        ],
      });
      const move = msg('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: px - endHalf, y: py, id: 0 },
          { x: px + endHalf, y: py, id: 1 },
        ],
      });
      const end = msg('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      return {
        messages: [start, move, end],
        awaits: [{ id: end.id, method: end.method }],
      };
    }
    case 'type':
      return single('Input.insertText', { text: String(cmd.text ?? '') });
    case 'key': {
      const modifiers = modifierBits(cmd.modifiers);
      const base = { key: cmd.key, code: cmd.code, modifiers };
      const messages = [msg('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })];
      // A single printable key emits a char event — but not under ctrl/meta/
      // alt, where the chord is a shortcut, not text input (shift still is).
      if (typeof cmd.key === 'string' && cmd.key.length === 1 && !(modifiers & 7)) {
        messages.push(
          msg('Input.dispatchKeyEvent', { type: 'char', ...base, text: cmd.text ?? cmd.key })
        );
      }
      const up = msg('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      messages.push(up);
      return { messages, awaits: [{ id: up.id, method: up.method }] };
    }
    case 'navigate':
      return single('Page.navigate', { url: String(cmd.url ?? '') });
    case 'back':
      return single('Runtime.evaluate', { expression: 'history.back()' });
    case 'forward':
      return single('Runtime.evaluate', { expression: 'history.forward()' });
    case 'reload':
      return single('Page.reload', {});
    default:
      return empty;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function describe(e) {
  return e && e.message ? e.message : String(e);
}

/**
 * Injects ONE queued command over the CDP socket and reports what happened.
 *
 * `io` is the transport (the live bridge passes the WebSocket; a test passes
 * a CDP client):
 *   io.send(msg)                — fire and forget
 *   io.awaitResponse(msg, ms)   — resolves when Chrome acks the message,
 *                                 rejects on a CDP error or a timeout
 *
 * The command's message list comes from injectCommandMessages; an optional
 * `fallback` twin (the scroll case) is injected ONLY when the primary
 * injection failed or timed out, so a Chrome that cannot answer a wheel
 * event (occluded window) still gets the scroll — and the queue never
 * freezes on a hung message.
 */
export async function injectOneCommand(cmd, io, idStart) {
  const { messages, awaits, fallback } = injectCommandMessages(cmd, idStart);
  const idsUsed = messages.length + (fallback ? fallback.messages.length : 0);
  if (messages.length === 0) {
    return { ok: false, fallbackUsed: false, error: 'unknown command type', idsUsed: 0 };
  }
  const run = async (msgs, awts) => {
    for (const m of msgs) {
      const aw = awts.find((a) => a.id === m.id);
      try {
        if (aw) await io.awaitResponse(m, aw.timeoutMs);
        else io.send(m);
      } catch (e) {
        return { ok: false, error: describe(e) };
      }
      if (aw && aw.sleepAfterMs > 0) await sleep(aw.sleepAfterMs);
    }
    return { ok: true };
  };
  const primary = await run(messages, awaits);
  if (primary.ok || !fallback) {
    return { ok: primary.ok, fallbackUsed: false, error: primary.error, idsUsed };
  }
  const fb = await run(fallback.messages, fallback.awaits);
  return { ok: fb.ok, fallbackUsed: true, error: fb.error || primary.error, idsUsed };
}

async function fetchJson(url, deadlineMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function postFrame(cfg, buf) {
  const res = await fetch(frameUrl(cfg), {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'image/jpeg' },
    body: buf,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function deleteLive(cfg) {
  try {
    await fetch(liveUrl(cfg), {
      method: 'DELETE',
      headers: { authorization: `Bearer ${cfg.token}` },
    });
  } catch {
    // best-effort — a stale live entry TTL-evicts on the server anyway
  }
}

function waitForOpen(ws, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no open within ${timeoutMs}ms`)), timeoutMs);
    const fail = (why) => () => {
      clearTimeout(timer);
      reject(new Error(why));
    };
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', fail('socket error before open'), { once: true });
    ws.addEventListener('close', fail('closed before open'), { once: true });
  });
}

async function main() {
  let cfg = null;
  const fatal = async (message) => {
    console.error(JSON.stringify({ ok: false, error: message }));
    if (cfg) await deleteLive(cfg);
    process.exit(1);
  };

  try {
    cfg = resolveConfig(parseArgs(process.argv.slice(2)));
  } catch (e) {
    await fatal(e.message);
  }
  if (typeof WebSocket !== 'function') {
    await fatal('the Node global WebSocket is unavailable — the bridge requires Node 22+');
  }

  let targets;
  try {
    targets = await fetchJson(`http://127.0.0.1:${cfg.cdpPort}/json`, 5000);
  } catch (e) {
    await fatal(
      `cannot reach Chrome CDP on 127.0.0.1:${cfg.cdpPort} (${describe(e)}) — ` +
        `is Chrome running with --remote-debugging-port=${cfg.cdpPort}?`
    );
  }

  let target;
  try {
    target = pickTarget(targets, cfg.targetId);
  } catch (e) {
    await fatal(e.message);
  }

  // Mutable holder for the live connection — all closures read conn.ws,
  // conn.targetId, conn.targetTitle so a swap updates everyone.
  let conn = { ws: null, targetId: target.id, targetTitle: target.title || target.id };

  let stopping = false;
  let lastPostAt = 0;
  // AI-246 keepalive: lastFrameAt stamps EVERY screencastFrame receipt (kept
  // or throttled); lastFrameData holds the base64 of the most recent KEPT
  // frame so a starved stream can re-POST it to refresh the 30s store TTL.
  let lastFrameAt = 0;
  let lastFrameData = null;
  // CSS px per frame px of the newest kept frame — scales injected input.
  let frameScale = { x: 1, y: 1 };
  let lastErrLogAt = 0;
  // CDP responses the input loop is waiting on, keyed by message id.
  const pending = new Map();
  // AI-246: Page.screencastFrameAck is a CDP command and must carry an integer
  // id — Chrome rejects an id-less message with "Message must have integer 'id'
  // property", which the v1 fatal-on-error path treated as a stream-ending
  // fault. Acks are fire-and-forget; use a high id range (10000+) so they never
  // collide with screencast (1-3), Emulation (4-5), or input (100+) ids, and so
  // any ack error response falls under the >= 100 non-fatal guard below.
  let nextAckId = 10000;

  // Attach to a CDP target: create WS, wait for open, wire listeners, send
  // Page.enable + startScreencastMessage, and RESET the frame state so
  // keepalive seeds a fresh screenshot of the new tab and never re-posts the
  // old tab's frame.
  async function attachToTarget(t) {
    let ws;
    try {
      ws = new WebSocket(t.webSocketDebuggerUrl);
    } catch (e) {
      throw new Error(`bad webSocketDebuggerUrl "${t.webSocketDebuggerUrl}" (${describe(e)})`);
    }
    try {
      await waitForOpen(ws, 10000);
    } catch (e) {
      try { ws.close(); } catch { /* ignore */ }
      throw new Error(`CDP WebSocket to target ${t.id} did not open (${describe(e)})`);
    }

    // Member: every Document request on this target goes through the fence.
    const interceptor = createRequestInterceptor({
      member: cfg.member === true,
      send: (m) => ws.send(JSON.stringify(m)),
      nextId: () => nextAckId++,
    });

    // Per-socket listeners: error/close on a socket that is no longer conn.ws
    // must NOT fatal() — log one throttled line and move on; close/error on the
    // current socket keeps today's fatal behaviour.
    ws.addEventListener('error', () => {
      if (!stopping && ws === conn.ws) void fatal('CDP WebSocket error');
    });
    ws.addEventListener('close', () => {
      if (!stopping && ws === conn.ws) void fatal('CDP WebSocket closed — the page target went away');
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (interceptor.onMessage(msg)) return;
      if (msg.id !== undefined && pending.has(msg.id)) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else waiter.resolve(msg.result);
        return;
      }
      if (msg.error && interceptor.enableId !== undefined && msg.id === interceptor.enableId) {
        // Fail closed: a member stream with no request fence must not run.
        if (ws === conn.ws) void fatal(`member request fence failed: ${msg.error.message || JSON.stringify(msg.error)}`);
        return;
      }
      if (msg.error) {
        // Emulation (ids 4/5) and un-awaited input messages (ids >= 100) are
        // non-fatal: older Chrome lacks the Emulation methods, and one bad
        // operator command must not kill the stream.
        if (msg.id === 4 || msg.id === 5 || (Number.isInteger(msg.id) && msg.id >= 100)) {
          const t2 = Date.now();
          if (t2 - lastErrLogAt >= 5000) {
            lastErrLogAt = t2;
            console.error(
              `screencast_bridge: CDP id ${msg.id} failed, ignored ` +
                `(${msg.error.message || JSON.stringify(msg.error)})`
            );
          }
          return;
        }
        // Fatal only if this is still the current socket
        if (ws === conn.ws) void fatal(`CDP command failed: ${msg.error.message || JSON.stringify(msg.error)}`);
        return;
      }
      if (msg.method !== 'Page.screencastFrame') return;
      const params = msg.params || {};
      try {
        ws.send(JSON.stringify({ id: nextAckId++, ...screencastAckMessage(params.sessionId) }));
      } catch {
        // socket mid-close — the shutdown path owns the exit
      }
      const now = Date.now();
      lastFrameAt = now;
      if (!shouldSendFrame(lastPostAt, now, cfg.fps)) return;
      lastPostAt = now;
      lastFrameData = params.data;
      const frameBuf = decodeFrameData(params.data);
      // The pane sends coordinates in the pixels of the frame it shows; CDP
      // injects CSS px. Capped frames (--max-width/--max-height below the
      // viewport) differ from CSS px, so re-derive the ratio for every kept frame.
      frameScale = frameCssScale(params.metadata, jpegDimensions(frameBuf));
      postFrame(cfg, frameBuf).catch((e) => {
        const t2 = Date.now();
        if (t2 - lastErrLogAt >= 5000) {
          lastErrLogAt = t2;
          console.error(`screencast_bridge: frame POST failed (${describe(e)})`);
        }
      });
    });

    conn = { ws, targetId: t.id, targetTitle: t.title || t.id };

    // Reset frame state so keepalive never re-posts the old tab's frame.
    lastFrameAt = 0;
    lastFrameData = null;
    frameScale = { x: 1, y: 1 };

    // Fence first: the interceptor must be live before the first navigation.
    interceptor.enable();
    ws.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
    for (const m of emulationEnableMessages()) ws.send(JSON.stringify(m));
    ws.send(JSON.stringify(startScreencastMessage(2, cfg)));
    console.error(
      `screencast_bridge: streaming "${conn.targetTitle}" → ${frameUrl(cfg)} ` +
        `at <=${cfg.fps}fps (task ${cfg.task}).`
    );
  }

  // Initial attach
  try {
    await attachToTarget(target);
  } catch (e) {
    await fatal(e.message);
  }

  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    const cur = conn;
    try { cur.ws?.send(JSON.stringify({ id: 3, method: 'Page.stopScreencast' })); } catch { /* closing anyway */ }
    await sleep(100); // let the stop frame flush before the close handshake
    try { cur.ws?.close(); } catch { /* already gone */ }
    await deleteLive(cfg);
    console.error(`screencast_bridge: ${signal} — stopped (task ${cfg.task}).`);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const sendAndAwait = (m, timeoutMs = 10000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(m.id);
        reject(new Error(`${m.method} (id ${m.id}) timed out`));
      }, timeoutMs);
      pending.set(m.id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        conn.ws.send(JSON.stringify(m));
      } catch (e) {
        pending.delete(m.id);
        clearTimeout(timer);
        reject(e);
      }
    });

  // Concurrent operator-input loop: long-polls the ingest-token endpoint and
  // injects each queued command over this same socket (ids from 100 up —
  // 1-3 screencast, 4-5 emulation). Exits quietly on 404/503 (server has no
  // input endpoint); 401 is fatal (bad token); anything else retries.
  let lastInputErrLogAt = 0;
  const logInputErr = (text) => {
    const t = Date.now();
    if (t - lastInputErrLogAt >= 5000) {
      lastInputErrLogAt = t;
      console.error(`screencast_bridge: ${text}`);
    }
  };
  let nextCmdId = 100;
  // Injects one batch of commands. Returns false when the bridge went fatal.
  const injectCmds = async (cmds) => {
    for (const cmd of cmds) {
      if (stopping) break;
      // AI-246 zombie-WS guard: a second page-level CDP client can evict
      // this socket without 'close' ever firing; a dead bridge must not
      // keep draining the input queue into the void. Defence-in-depth on
      // top of the 'close' → fatal() listener above.
      if (conn.ws?.readyState !== WebSocket.OPEN) {
        await fatal('CDP WebSocket is not open — refusing to drain the input queue');
        return false;
      }
      const scaled = scaleInputCommand(cmd, frameScale);
      const res = await injectOneCommand(
        scaled,
        {
          send: (m) => conn.ws.send(JSON.stringify(m)),
          awaitResponse: (m, timeoutMs) => sendAndAwait(m, timeoutMs),
        },
        nextCmdId
      );
      nextCmdId += res.idsUsed;
      if (nextCmdId > 1_000_000 && pending.size === 0) nextCmdId = 100;
      if (!res.ok) {
        if (res.error === 'unknown command type') {
          logInputErr(`input command ignored — unknown type "${cmd && cmd.type}"`);
        } else {
          logInputErr(
            `input ${cmd.type} failed (${res.error})` +
              (res.fallbackUsed ? ' — fallback path used' : '')
          );
        }
      }
    }
    return true;
  };
  // One injector for every poll loop (primary + --also-task): batches queue on
  // a promise chain, so a tap from one task and a key from another never
  // interleave their CDP message sequences, and arrival order is kept.
  let injectChain = Promise.resolve();
  const serialInject = (cmds) => {
    const run = injectChain.then(() => injectCmds(cmds));
    injectChain = run.catch(() => {});
    return run;
  };
  const inputPollLoop = async (taskId) => {
    let lastSeq = 0;
    while (!stopping) {
      let res;
      try {
        res = await fetch(inputPollUrl(cfg, lastSeq, taskId), {
          headers: { authorization: `Bearer ${cfg.token}` },
          signal: AbortSignal.timeout(30000), // the server holds ~25s
        });
      } catch (e) {
        if (stopping) break;
        logInputErr(`input poll failed (${describe(e)})`);
        await sleep(1000);
        continue;
      }
      if (res.status === 401) {
        await fatal('input poll returned 401 — bad PA_SCREENCAST_INGEST_TOKEN');
        return;
      }
      if (res.status === 404 || res.status === 503) break;
      if (!res.ok) {
        logInputErr(`input poll returned HTTP ${res.status}`);
        await sleep(1000);
        continue;
      }
      const { cmds, maxSeq } = parseInputPollResponse(await res.text(), lastSeq);
      if ((await serialInject(cmds)) === false) return;
      lastSeq = maxSeq;
    }
  };

  // AI-246 keepalive: Page.startScreencast only emits on repaint, so a static
  // (login wall / CAPTCHA) or occluded page starves the stream and the 30s
  // store TTL evicts the pane — exactly when the operator needs it. Every 5s
  // (unref'd — never blocks exit): starved + kept frame → re-POST it; starved
  // + never framed → Page.captureScreenshot and POST that. Failures only log;
  // the next tick retries.
  const KEEPALIVE_MS = 12000; // store TTL is 30s — ~2.5x margin
  // Keepalive screenshot ids live above the input wrap ceiling (1M) and clear
  // of the unbounded ack counter (10000+); errors on them are non-fatal via
  // the >= 100 guard in the message handler.
  let nextKeepaliveId = 2000000;
  const keepalive = setInterval(() => {
    if (stopping) return;
    const action = shouldKeepalive(
      lastFrameAt,
      Date.now(),
      KEEPALIVE_MS,
      lastFrameData !== null,
      conn.ws?.readyState === WebSocket.OPEN
    );
    if (action === 'repost') {
      postFrame(cfg, decodeFrameData(lastFrameData)).catch((e) => {
        const t = Date.now();
        if (t - lastErrLogAt >= 5000) {
          lastErrLogAt = t;
          console.error(`screencast_bridge: keepalive repost failed (${describe(e)})`);
        }
      });
    } else if (action === 'screenshot') {
      sendAndAwait({
        id: nextKeepaliveId++,
        method: 'Page.captureScreenshot',
        params: { format: 'jpeg', quality: cfg.quality, fromSurface: true },
      })
        .then((result) => {
          const data = result && result.data;
          if (typeof data !== 'string' || data.length === 0) {
            throw new Error('Page.captureScreenshot returned no data');
          }
          const buf = decodeFrameData(data);
          // A screenshot is in DEVICE pixels (CSS x devicePixelRatio) and
          // carries no screencast metadata: the layout metrics give the CSS
          // viewport the operator's taps must land in.
          const dims = jpegDimensions(buf);
          sendAndAwait({ id: nextKeepaliveId++, method: 'Page.getLayoutMetrics', params: {} })
            .then((lm) => {
              const vp = lm && (lm.cssVisualViewport || lm.visualViewport);
              frameScale = frameCssScale(vp && { deviceWidth: vp.clientWidth, deviceHeight: vp.clientHeight }, dims);
            })
            .catch(() => { /* keep the previous scale */ });
          return postFrame(cfg, buf);
        })
        .catch((e) => {
          console.error(`screencast_bridge: keepalive screenshot failed (${describe(e)})`);
        });
    }
  }, 5000);
  keepalive.unref();

  // Follow loop: re-check /json every 4s and switch to the newest page target
  // when --target-id is NOT pinned.
  const FOLLOW_MS = 4000;
  let lastFollowLogAt = 0;
  const follow = setInterval(async () => {
    if (stopping) return;
    if (cfg.targetId) return; // pinned — never follow
    let targets;
    try {
      targets = await fetchJson(`http://127.0.0.1:${cfg.cdpPort}/json`, 5000);
    } catch (e) {
      const t = Date.now();
      if (t - lastFollowLogAt >= 5000) {
        lastFollowLogAt = t;
        console.error(`screencast_bridge: follow fetch failed (${describe(e)})`);
      }
      return;
    }
    let decision;
    try {
      decision = tabFollowDecision(targets, conn.targetId, cfg.targetId);
    } catch (e) {
      const t = Date.now();
      if (t - lastFollowLogAt >= 5000) {
        lastFollowLogAt = t;
        console.error(`screencast_bridge: follow decision failed (${describe(e)})`);
      }
      return;
    }
    if (decision.action === 'stay') return;

    // Switch procedure
    const newTarget = decision.target;
    // Reject every pending command with 'target switched' (their commands fail
    // per-command; the input loop already logs and continues).
    for (const [, waiter] of pending) {
      waiter.reject(new Error('target switched'));
    }
    pending.clear();

    // Best-effort stopScreencast + close on the old socket.
    const oldWs = conn.ws;
    if (oldWs && oldWs.readyState === WebSocket.OPEN) {
      try { oldWs.send(JSON.stringify({ id: 3, method: 'Page.stopScreencast' })); } catch { /* ignore */ }
      try { oldWs.close(); } catch { /* ignore */ }
    }

    // Attach to the new target.
    try {
      await attachToTarget(newTarget);
      console.error(`screencast_bridge: switched to tab "${newTarget.title || newTarget.id}" (task ${cfg.task}).`);
    } catch (e) {
      const t = Date.now();
      if (t - lastFollowLogAt >= 5000) {
        lastFollowLogAt = t;
        console.error(`screencast_bridge: switch to tab "${newTarget.title || newTarget.id}" failed (${describe(e)})`);
      }
      // If the new attach fails but the old socket is still open, keep the old
      // one and retry on the next tick; if the new attach fails with no live
      // socket, fatal().
      const oldStillOpen = oldWs && oldWs.readyState === WebSocket.OPEN;
      if (!oldStillOpen) await fatal(`CDP WebSocket lost during tab switch and re-attach failed (${describe(e)})`);
      // Otherwise conn still points to the old socket; next tick retries.
    }
  }, FOLLOW_MS);
  follow.unref();

  void inputPollLoop(cfg.task);
  for (const id of cfg.alsoTasks) void inputPollLoop(id);
}

// main() runs ONLY on direct entry — importing this module (tests) must not
// open sockets. realpathSync guards the Windows drive-letter/realpath variants.
function isMainEntry() {
  if (!process.argv[1]) return false;
  if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  main().catch((e) => {
    console.error(JSON.stringify({ ok: false, error: describe(e) }));
    process.exit(1);
  });
}
