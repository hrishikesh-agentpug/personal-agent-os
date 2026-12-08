/** Nights log of the Mac (build-spec 2.3): `<PA_HOME>/flow/nights.jsonl`, append-only; the dispatcher writes
 *  `dispatched`, the runner writes `terminal`. */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { flowDir } from './ledger.js';

export interface NightRow {
  v: 1;
  /** YYYY-MM-DD, the date of the start time. */
  night: string;
  event: 'dispatched' | 'terminal';
  at: string;
  runId: string;
  result: string | null;
  class: 'ok' | 'quiet' | 'minor' | 'major' | null;
  reason: string | null;
  detail: string | null;
}
export const nightsPath = (paHome: string): string => join(flowDir(paHome), 'nights.jsonl');

export function appendNight(paHome: string, row: NightRow): void {
  mkdirSync(flowDir(paHome), { recursive: true });
  appendFileSync(nightsPath(paHome), `${JSON.stringify(row)}\n`, { flag: 'a' });
}

export function readNights(paHome: string): NightRow[] {
  const p = nightsPath(paHome);
  if (!existsSync(p)) return [];
  const rows: NightRow[] = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const r = JSON.parse(line) as NightRow;
      if (r && r.v === 1 && (r.event === 'dispatched' || r.event === 'terminal') && typeof r.night === 'string') rows.push(r);
    } catch { /* skipped */ }
  }
  return rows;
}
