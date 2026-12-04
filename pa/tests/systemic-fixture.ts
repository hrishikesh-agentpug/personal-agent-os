/**
 * Shared test fixture for the systemic-failure detectors (the 2026-09-28 systemic-failure
 * spec, §5.2 item 12). NOT a test file itself — imported by systemic-ledger-detectors.test.ts,
 * systemic-log-detectors.test.ts, alert-census-systemic.test.ts and systemic-e2e.test.ts.
 */
import { mkdir, appendFile, writeFile } from 'fs/promises';
import { join } from 'path';
import Database from 'better-sqlite3';
import type { DetectorContext, SystemicConfig } from '../src/lib/systemic-types.js';
import { DEFAULT_SYSTEMIC_CONFIG } from '../src/lib/systemic-types.js';
import { DELIVERY_DLQ_FILENAME } from '../src/lib/delivery-dlq.js';

const LEDGER_SCHEMA = `
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('voice','text','skill')),
  transcript TEXT, request_text TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to TEXT, routing_reason TEXT, result_summary TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '', worker_dispatch_id TEXT, feedback_about TEXT, result_short TEXT
);
CREATE TABLE events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, ref_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('task.received','task.routed','task.progress','task.input_needed','task.input_received','task.result_ready','task.completed','task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary TEXT, payload_json TEXT NOT NULL DEFAULT '{}', ts TEXT NOT NULL
);
CREATE INDEX events_task_ts ON events(task_id, event_id);
`;

export interface FixtureTaskRow {
  task_id: string;
  tenant_id?: string;
  source?: 'voice' | 'text' | 'skill';
  transcript?: string | null;
  request_text?: string;
  state: 'received' | 'transcribing' | 'routed' | 'running' | 'awaiting_input' | 'transcribe_failed' | 'done' | 'failed' | 'cancelled';
  routed_to?: string | null;
  routing_reason?: string | null;
  result_summary?: string | null;
  created_at: string;
  updated_at: string;
  conversation_id?: string;
  worker_dispatch_id?: string | null;
  feedback_about?: string | null;
  result_short?: string | null;
}

export interface FixtureEventRow {
  tenant_id?: string;
  task_id: string;
  ref_id?: string;
  kind: 'task.received' | 'task.routed' | 'task.progress' | 'task.input_needed' | 'task.input_received'
    | 'task.result_ready' | 'task.completed' | 'task.failed' | 'task.cancelled' | 'task.rerouted' | 'task.transcribed';
  summary?: string | null;
  payload?: Record<string, unknown>;
  ts: string;
}

/** Creates `<ph>/voice-inbox/ledger.sqlite` with the WP-0-pinned schema and returns the
 *  open handle (readwrite — caller seeds rows, closes when done). */
export async function createFixtureLedger(ph: string): Promise<Database.Database> {
  const dir = join(ph, 'voice-inbox');
  await mkdir(dir, { recursive: true });
  const db = new Database(join(dir, 'ledger.sqlite'));
  db.pragma('busy_timeout = 3000');
  db.exec(LEDGER_SCHEMA);
  return db;
}

let seedCounter = 0;

/** Inserts one `tasks` row; sensible defaults for every column not required by the caller. */
export function seedTask(db: Database.Database, row: FixtureTaskRow): void {
  db.prepare(
    `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, routed_to,
      routing_reason, result_summary, created_at, updated_at, conversation_id, worker_dispatch_id,
      feedback_about, result_short)
     VALUES (@task_id, @tenant_id, @source, @transcript, @request_text, @state, @routed_to,
      @routing_reason, @result_summary, @created_at, @updated_at, @conversation_id, @worker_dispatch_id,
      @feedback_about, @result_short)`,
  ).run({
    task_id: row.task_id,
    tenant_id: row.tenant_id ?? 'default',
    source: row.source ?? 'voice',
    transcript: row.transcript ?? null,
    request_text: row.request_text ?? 'test request',
    state: row.state,
    routed_to: row.routed_to ?? null,
    routing_reason: row.routing_reason ?? null,
    result_summary: row.result_summary ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    conversation_id: row.conversation_id ?? '',
    worker_dispatch_id: row.worker_dispatch_id ?? null,
    feedback_about: row.feedback_about ?? null,
    result_short: row.result_short ?? null,
  });
}

/** Inserts one `events` row; `payload` is JSON-stringified into `payload_json`. */
export function seedEvent(db: Database.Database, row: FixtureEventRow): void {
  seedCounter += 1;
  db.prepare(
    `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
     VALUES (@tenant_id, @task_id, @ref_id, @kind, @summary, @payload_json, @ts)`,
  ).run({
    tenant_id: row.tenant_id ?? 'default',
    task_id: row.task_id,
    ref_id: row.ref_id ?? `fixture-ref-${seedCounter}`,
    kind: row.kind,
    summary: row.summary ?? null,
    payload_json: JSON.stringify(row.payload ?? {}),
    ts: row.ts,
  });
}

/** ISO timestamp `ms` milliseconds before `nowMs`. */
export function isoAgo(nowMs: number, ms: number): string {
  return new Date(nowMs - ms).toISOString();
}

/** Writes rows as JSONL to `<ph>/app.log.jsonl` (appends — matches the live log format read
 *  by alert-census's shard selector). */
export async function writeAppLog(ph: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  await appendFile(join(ph, 'app.log.jsonl'), text, 'utf8');
}

/** Writes rows as JSONL to `<ph>/model-router-shadow.jsonl` (the default shadow path). */
export async function writeShadow(ph: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  await writeFile(join(ph, 'model-router-shadow.jsonl'), text, 'utf8');
}

/** Writes rows as JSONL to `<ph>/voice-inbox/delivery-dlq.jsonl`. */
export async function writeDlq(ph: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const dir = join(ph, 'voice-inbox');
  await mkdir(dir, { recursive: true });
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  await writeFile(join(dir, DELIVERY_DLQ_FILENAME), text, 'utf8');
}

/** A DetectorContext with a 24h window ending at `nowMs`, resolved config defaults and
 *  overBudget always false — the common case for a detector unit test. */
export function detectorCtx(ph: string, nowMs: number, overrides?: Partial<DetectorContext> & { config?: Partial<SystemicConfig> }): DetectorContext {
  const config: SystemicConfig = { ...DEFAULT_SYSTEMIC_CONFIG, ...(overrides?.config ?? {}) };
  return {
    paHome: ph,
    sinceMs: nowMs - 24 * 3_600_000,
    untilMs: nowMs,
    config,
    shadowPath: join(ph, 'model-router-shadow.jsonl'),
    overBudget: () => false,
    ...overrides,
    ...(overrides?.config ? { config } : {}),
  };
}
