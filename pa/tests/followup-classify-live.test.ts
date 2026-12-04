/**
 * Follow-up classifier regression gate, real CLI (turn parts slice C, SPEC-C
 * §5.5). Opt-in: PA_LIVE_CLASSIFY=1. Model: PA_LIVE_CLASSIFY_MODEL (default
 * claude-haiku-5-5), command PA_LIVE_CLASSIFY_COMMAND, config dir
 * PA_LIVE_CLASSIFY_CLAUDE_CONFIG_DIR, corrections PA_LIVE_CLASSIFY_CORRECTIONS,
 * ledger PA_LIVE_CLASSIFY_LEDGER, optional report PA_LIVE_CLASSIFY_REPORT.
 * C0 always runs so the file is never dark; its helpers can fail.
 */
import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { defaultFamilyRunner } from '../src/lib/model-router/glance-writer.js';
import { toolLessModelCall } from '../src/lib/model-router/quick-ask.js';
import {
  buildFollowupRequest,
  classifyFollowup,
  FOLLOWUP_QUESTION_ID,
  type FollowupEvidence,
} from '../src/lib/model-router/followup-classify.js';

const LIVE = process.env.PA_LIVE_CLASSIFY === '1';
const MODEL = process.env.PA_LIVE_CLASSIFY_MODEL ?? 'claude-haiku-5-5';
const COMMAND = process.env.PA_LIVE_CLASSIFY_COMMAND ?? 'claude';
const CONFIG_DIR = process.env.PA_LIVE_CLASSIFY_CLAUDE_CONFIG_DIR;
const CORRECTIONS = process.env.PA_LIVE_CLASSIFY_CORRECTIONS;
const LEDGER = process.env.PA_LIVE_CLASSIFY_LEDGER;
const REPORT = process.env.PA_LIVE_CLASSIFY_REPORT;
const TEST_MS = 30 * 60_000;
const ORDER = ['queue', 'redirect', 'ask', 'answer'] as const;

interface Correction { taskId: string; text: string; expected: string }
interface Row { expected: string; old: string; new: string }

export function loadCorrections(path: string): Correction[] {
  const out: Correction[] = [];
  let raw = '';
  try { raw = readFileSync(path, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let j: Record<string, unknown>;
    try { j = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (j === null || typeof j !== 'object' || j.removed) continue;
    const expected = j.corrected_to;
    const taskId = j.task_id;
    const text = j.text ?? j.message;
    if (typeof expected !== 'string' || !(ORDER as readonly string[]).includes(expected)) continue;
    if (typeof taskId !== 'string' || typeof text !== 'string') continue;
    out.push({ taskId, text, expected });
  }
  return out;
}

export function runningRequestFor(ledgerPath: string, taskId: string): string | undefined {
  try {
    const db = new Database(ledgerPath, { readonly: true, fileMustExist: true });
    try {
      const f = db.prepare('SELECT conversation_id, created_at FROM followups WHERE task_id = ?').get(taskId) as { conversation_id: string; created_at: string } | undefined;
      if (f === undefined) return undefined;
      const r = db.prepare(
        "SELECT COALESCE(request_text, transcript, '') AS t FROM tasks WHERE conversation_id = ? AND created_at < ? AND task_id NOT IN (SELECT task_id FROM followups) ORDER BY created_at DESC LIMIT 1",
      ).get(f.conversation_id, f.created_at) as { t: string } | undefined;
      return r !== undefined && r.t !== '' ? r.t : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export function majority(labels: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  let best = '';
  let bestN = -1;
  const keys = [...counts.keys()].sort((a, b) => {
    const ia = (ORDER as readonly string[]).indexOf(a);
    const ib = (ORDER as readonly string[]).indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const k of keys) {
    const n = counts.get(k)!;
    if (n > bestN) { best = k; bestN = n; }
  }
  return best;
}

export function regressions(rows: readonly Row[]): number[] {
  const out: number[] = [];
  rows.forEach((r, i) => {
    if ((r.expected === 'redirect' || r.expected === 'queue') && r.old === r.expected && r.new !== r.expected) out.push(i);
  });
  return out;
}

function cfgRunner(c: Parameters<typeof defaultFamilyRunner>[0]) {
  return defaultFamilyRunner(CONFIG_DIR ? { ...c, env: { ...c.env, CLAUDE_CONFIG_DIR: CONFIG_DIR } } : c);
}

async function labelOnce(ev: FollowupEvidence): Promise<string> {
  const d = await classifyFollowup(ev, { budgetMs: 90_000 }, {
    askFn: async () => ({ ok: false }) as never,
    modelFn: (p, ms) => toolLessModelCall({ cli: 'claude', command: COMMAND, model: MODEL }, p, ms, cfgRunner),
    groqFn: async () => null,
  });
  return d.by === 'fallback' ? 'fallback' : d.kind;
}

async function labels(ev: FollowupEvidence, widened: boolean): Promise<string[]> {
  const e = widened ? { ...ev, widened: true } : ev;
  return Promise.all([0, 1, 2].map(() => labelOnce(e)));
}

async function pool<T, R>(items: readonly T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

describe('followup-classify live', () => {
  it('C0 offline: the loader, the majority rule and the regression rule can fail', () => {
    assert.deepEqual(regressions([
      { expected: 'redirect', old: 'redirect', new: 'queue' },
      { expected: 'queue', old: 'queue', new: 'queue' },
      { expected: 'ask', old: 'ask', new: 'queue' },
      { expected: 'redirect', old: 'queue', new: 'redirect' },
    ]), [0]);
    assert.equal(majority(['ask', 'queue', 'ask']), 'ask');
    assert.equal(majority(['ask', 'queue', 'redirect']), 'queue');
    const dir = mkdtempSync(join(tmpdir(), 'fc-live-'));
    try {
      const f = join(dir, 'c.jsonl');
      writeFileSync(f, [
        JSON.stringify({ task_id: 'vi-aaaaaaaaaaa1', text: 'use Postgres', corrected_to: 'redirect' }),
        JSON.stringify({ task_id: 'vi-aaaaaaaaaaa2', text: 'gone', corrected_to: 'queue', removed: true }),
        '{not json',
      ].join('\n'));
      const rows = loadCorrections(f);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.expected, 'redirect');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const q = buildFollowupRequest({ message: 'x', widened: true }).questions[FOLLOWUP_QUESTION_ID] as { instructions: string };
    assert.match(q.instructions, /even when it is substantive/);
  });

  it('C1 live: the stored corrections set — the widened criteria never lose a redirect or queue verdict the earlier criteria got right', { skip: !LIVE || !CORRECTIONS || !existsSync(CORRECTIONS), timeout: TEST_MS }, async () => {
    const corrections = loadCorrections(CORRECTIONS!);
    assert.ok(corrections.length > 0, 'the corrections file holds usable rows');
    const results = await pool(corrections, 4, async (c) => {
      const req = LEDGER ? runningRequestFor(LEDGER, c.taskId) : undefined;
      const ev: FollowupEvidence = { message: c.text, ...(req ? { running: { request: req } } : {}) };
      const [o, n] = [await labels(ev, false), await labels(ev, true)];
      return { c, o, n };
    });
    const rows: Row[] = results.map((r) => ({ expected: r.c.expected, old: majority(r.o), new: majority(r.n) }));
    results.forEach((r, i) => {
      console.log(`${r.c.expected} · ${rows[i]!.old} · ${rows[i]!.new} · ${r.c.text.slice(0, 60).replace(/\s+/g, ' ')}`);
    });
    if (REPORT) writeFileSync(REPORT, JSON.stringify({ model: MODEL, rows: results.map((r, i) => ({ ...rows[i], text: r.c.text, old_runs: r.o, new_runs: r.n })), regressions: regressions(rows) }, null, 2));
    assert.equal(results.every((r) => r.o.every((l) => l === 'fallback')), false, 'earlier criteria: the model answered at least once');
    assert.equal(results.every((r) => r.n.every((l) => l === 'fallback')), false, 'widened criteria: the model answered at least once');
    assert.deepEqual(regressions(rows), []);
  });

  it('C2 live: control cases land where the widened criteria say', { skip: !LIVE, timeout: TEST_MS }, async () => {
    const controls: { message: string; request: string; expected: string }[] = [
      { message: "what's the weather tomorrow?", request: 'Draft the launch email for the new plan', expected: 'queue' },
      { message: 'after that, send me a summary', request: 'Migrate the billing tables to the new schema', expected: 'queue' },
      { message: 'actually use Postgres, not MySQL', request: 'Migrate the billing tables to MySQL', expected: 'redirect' },
      { message: 'also add a pricing table to this email', request: 'Draft the launch email for the new plan', expected: 'redirect' },
      { message: 'how far along is it?', request: 'Migrate the billing tables to the new schema', expected: 'ask' },
      { message: 'which files did the migration touch?', request: 'Migrate the billing tables to the new schema', expected: 'ask' },
    ];
    const results = await pool(controls, 4, async (c) => {
      const ev: FollowupEvidence = { message: c.message, running: { request: c.request } };
      return { c, wide: majority(await labels(ev, true)), old: majority(await labels(ev, false)) };
    });
    for (const r of results) console.log(`control ${r.c.expected} · widened ${r.wide} · old ${r.old} · ${r.c.message}`);
    for (const r of results) assert.equal(r.wide, r.c.expected, `control "${r.c.message}"`);
  });
});
