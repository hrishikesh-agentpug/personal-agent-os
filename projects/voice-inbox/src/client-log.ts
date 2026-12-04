/**
 * Client (APK/PWA) diagnostic log (vi-6b5433e7a73c, spec
 * plans/2026-09-28-client-log-upload-SPEC.md WP1): one JSONL line per
 * accepted POST /api/v1/client-logs under
 * ~/.pa/voice-inbox/logs/client-logs.jsonl — observation only, built on the
 * generic rotation+ordered-append mechanics of request-log.ts (createJsonlLogger —
 * NEVER a second copy of them). The server does NOT judge content: the
 * never-transcript-contents rule is enforced client-side; each event is a
 * short {ts, level, msg} string triple the client already capped. Writes are
 * fire-and-forget and never throw into the router (same doctrine as
 * request-log.ts); rotation is an append-time size cap
 * (client-logs-<stamp>.log, newest 2 kept).
 */

import { join } from 'node:path';
import { voiceInboxDir } from './config.js';
import { createJsonlLogger } from './request-log.js';

/** One validated client event (WP2's coercion output). */
export interface ClientLogEvent {
  ts: string;
  level: string;
  msg: string;
}

export interface ClientLogEntry {
  /** ISO-8601 UTC at upload. */
  ts: string;
  tenant_id: string;
  /** events.length — duplicated so a shard reader sees the count up front. */
  count: number;
  /** Already truncated to 300 chars at format time. */
  ua: string;
  shell: string;
  /** True when the upload came from the Android wrapper. */
  wrapper: boolean;
  events: ClientLogEvent[];
}

/** Path helper — reuses config.ts's ONE root resolution (voiceInboxDir /
 *  paHome / PA_HOME), never a second one. */
export function clientLogsLogPath(): string {
  return join(voiceInboxDir(), 'logs', 'client-logs.jsonl');
}

/** One JSONL line; key order is a pinned assertion target — never reorder:
 *  ts, tenant_id, count, ua, shell, wrapper, events. */
export function formatClientLogLine(entry: ClientLogEntry): string {
  return JSON.stringify({
    ts: entry.ts,
    tenant_id: entry.tenant_id,
    count: entry.count,
    ua: entry.ua.slice(0, 300),
    shell: entry.shell,
    wrapper: entry.wrapper,
    events: entry.events,
  });
}

export interface ClientLoggerDeps {
  /** Test seam — replaces the append primitive; rotation still runs. */
  appendImpl?: (path: string, line: string) => Promise<void>;
  now?: () => Date;
  maxBytes?: number;
}

/**
 * Returns a SYNCHRONOUS void logger over client-logs.jsonl
 * (shardPrefix 'client-logs', newest 2 shards kept): callers never await it
 * and it never throws — a write failure degrades to console.error, exactly
 * like the request log.
 */
export function createClientLogger(deps: ClientLoggerDeps = {}): (entry: ClientLogEntry) => void {
  const log = createJsonlLogger(clientLogsLogPath(), {
    shardPrefix: 'client-logs',
    keepShards: 2,
    appendImpl: deps.appendImpl,
    now: deps.now,
    maxBytes: deps.maxBytes,
  });
  return (entry: ClientLogEntry): void => {
    log(formatClientLogLine(entry));
  };
}
