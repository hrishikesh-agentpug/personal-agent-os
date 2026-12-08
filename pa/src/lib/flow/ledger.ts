/** Public-write ledger of the Mac publisher (build-spec 2.3): `<PA_HOME>/flow/ledger.jsonl`, append-only.
 *  An `intent` row is written before every public push; a `done` or `void` row with the same id follows it. */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { randomBytes } from 'crypto';
import { isoOf, stampOf } from './records.js';

export type LedgerKind = 'publish' | 'fix' | 'promote';
export type LedgerStatus = 'intent' | 'done' | 'void';
export interface LedgerRow {
  v: 1;
  at: string;
  id: string;
  kind: LedgerKind;
  ref: string;
  old: string;
  new: string;
  approval: string;
  verdicts: string[];
  status: LedgerStatus;
}

export const flowDir = (paHome: string): string => join(paHome, 'flow');
export const ledgerPath = (paHome: string): string => join(flowDir(paHome), 'ledger.jsonl');

export function newLedgerId(now: Date): string {
  return `${stampOf(now)}-${randomBytes(4).toString('hex')}`;
}

export function appendLedger(paHome: string, row: LedgerRow): void {
  const p = ledgerPath(paHome);
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, `${JSON.stringify(row)}\n`, { flag: 'a' });
}

/** Every well-formed row, file order. A malformed line is skipped (it can only hide an intent, which the
 *  publisher hook then refuses: failing closed). */
export function readLedger(paHome: string): LedgerRow[] {
  const p = ledgerPath(paHome);
  if (!existsSync(p)) return [];
  const rows: LedgerRow[] = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const r = JSON.parse(line) as LedgerRow;
      if (r && r.v === 1 && typeof r.id === 'string' && (r.status === 'intent' || r.status === 'done' || r.status === 'void')) rows.push(r);
    } catch { /* skipped */ }
  }
  return rows;
}

/** `intent` rows with no later `done` or `void` row of the same id. */
export function openIntents(rows: LedgerRow[]): LedgerRow[] {
  const closed = new Set<string>();
  for (const r of rows) if (r.status !== 'intent') closed.add(r.id);
  return rows.filter((r) => r.status === 'intent' && !closed.has(r.id));
}

export function writeIntent(paHome: string, now: Date, o: { kind: LedgerKind; ref: string; old: string; new: string; approval: string; verdicts: string[] }): LedgerRow {
  const row: LedgerRow = { v: 1, at: isoOf(now), id: newLedgerId(now), kind: o.kind, ref: o.ref, old: o.old, new: o.new, approval: o.approval, verdicts: o.verdicts, status: 'intent' };
  appendLedger(paHome, row);
  return row;
}

export function closeIntent(paHome: string, now: Date, intent: LedgerRow, status: 'done' | 'void'): void {
  appendLedger(paHome, { ...intent, at: isoOf(now), status });
}
