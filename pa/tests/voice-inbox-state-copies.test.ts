import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { dirname, join, relative, sep } from 'path';

/** Walk up from this compiled test file to the repo root (the directory that holds projects/voice-inbox/src/ledger.ts). */
function repoRoot(startDir: string): string {
  let dir = startDir;
  while (!existsSync(join(dir, 'projects', 'voice-inbox', 'src', 'ledger.ts'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('repo root not found above ' + startDir);
    dir = up;
  }
  return dir;
}

/** The task-state categories, re-derived from ledger.ts text: terminal = every out-edge is to cancelled (or none); live = the rest, in TASK_STATES order. */
function deriveFromLedgerText(text: string): { all: string[]; live: string[]; terminal: Set<string> } {
  const statesBody = /export const TASK_STATES = \[([\s\S]*?)\] as const;/.exec(text)?.[1];
  const tableBody = /export const TASK_TRANSITIONS[^=]*= \{([\s\S]*?)\n\};/.exec(text)?.[1];
  if (!statesBody || !tableBody) throw new Error('TASK_STATES / TASK_TRANSITIONS literal not found in ledger.ts');
  const all = [...statesBody.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  const table: Record<string, string[]> = {};
  for (const m of tableBody.matchAll(/^\s*([a-z_]+): \[([^\]]*)\]/gm)) {
    table[m[1]] = [...m[2].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  }
  if (Object.keys(table).sort().join() !== [...all].sort().join()) throw new Error('TASK_TRANSITIONS keys differ from TASK_STATES');
  const terminal = new Set(all.filter((s) => table[s].every((t) => t === 'cancelled')));
  return { all, live: all.filter((s) => !terminal.has(s)), terminal };
}

const STATE_ALT = 'received|transcribing|routed|running|awaiting_input|transcribe_failed|done|failed|cancelled';
const LIST_RE = new RegExp(`['"](?:${STATE_ALT})['"](?:\\s*,\\s*['"](?:${STATE_ALT})['"])+`, 'g');
const CHAIN_RE = new RegExp(
  `(?:[\\w.?]+\\s*===?\\s*['"](?:${STATE_ALT})['"]\\s*\\|\\|\\s*)+[\\w.?]+\\s*===?\\s*['"](?:${STATE_ALT})['"]`,
  'g'
);
const NAME_RE = new RegExp(`['"](${STATE_ALT})['"]`, 'g');
type Category = 'ALL' | 'LIVE' | 'TERMINAL';
// Allowlist keys are package-relative paths with '/' separators, or they never
// match on Windows: relative(root, file).split(sep).join('/').

/** Every literal copy of a FULL category in `text` (lists and === chains). */
function scanCopies(
  text: string,
  cats: { all: readonly string[]; live: readonly string[]; terminal: ReadonlySet<string> }
): Array<{ category: Category; line: number }> {
  const same = (got: Set<string>, want: Iterable<string>): boolean => {
    const w = new Set(want);
    return got.size === w.size && [...w].every((x) => got.has(x));
  };
  const out: Array<{ category: Category; line: number }> = [];
  for (const re of [LIST_RE, CHAIN_RE]) {
    for (const m of text.matchAll(re)) {
      const got = new Set([...m[0].matchAll(NAME_RE)].map((x) => x[1]));
      const category: Category | null = same(got, cats.all) ? 'ALL'
        : same(got, cats.live) ? 'LIVE'
        : same(got, cats.terminal) ? 'TERMINAL'
        : null;
      if (category) out.push({ category, line: text.slice(0, m.index).split('\n').length });
    }
  }
  return out;
}

const ROOT = repoRoot(__dirname);
const PA_SRC = join(ROOT, 'pa', 'src');
const cats = deriveFromLedgerText(readFileSync(join(ROOT, 'projects', 'voice-inbox', 'src', 'ledger.ts'), 'utf8'));

/** Every non-test .ts file under pa/src, recursively. */
function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(p));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

interface Hit { file: string; category: Category; line: number; lineText: string }

/** Full-category scan hits over all of pa/src, minus the brief's allowlist:
 *  the pinned-copy file (voice-inbox-ledger.ts) is exempt entirely; glance.ts
 *  is exempt ONLY for its NOT_LIVE_STATES hit (it carries `result_ready`, a
 *  not-a-state token that breaks the chain after the four terminal states, so
 *  it scans as a TERMINAL superset-copy — a not-live set, never a state copy). */
function offendingHits(): Hit[] {
  const out: Hit[] = [];
  for (const file of listTsFiles(PA_SRC)) {
    const text = readFileSync(file, 'utf8');
    const rel = relative(PA_SRC, file).split(sep).join('/');
    for (const hit of scanCopies(text, cats)) {
      if (rel === 'lib/voice-inbox-ledger.ts') continue;
      if (rel === 'lib/model-router/glance.ts' && text.split('\n')[hit.line - 1].includes('result_ready')) continue;
      out.push({ file: rel, category: hit.category, line: hit.line, lineText: text.split('\n')[hit.line - 1].trim() });
    }
  }
  return out;
}

describe('voice-inbox state copies in pa/src', () => {
  it('no non-test .ts file under pa/src holds a full-category state copy outside the pinned-copy allowlist (P1)', () => {
    const offenders = offendingHits();
    assert.deepEqual(offenders, [], `unexpected full-category state copies:\n${offenders.map((h) => `${h.file}:${h.line} (${h.category}) ${h.lineText}`).join('\n')}`);
  });

  it('the pinned-copy files hold exactly one TERMINAL and one LIVE copy (ledger) and one TERMINAL-category scan hit (glance NOT_LIVE_STATES) (P2)', () => {
    const ledgerHits = scanCopies(readFileSync(join(PA_SRC, 'lib', 'voice-inbox-ledger.ts'), 'utf8'), cats);
    assert.equal(ledgerHits.filter((h) => h.category === 'TERMINAL').length, 1, 'voice-inbox-ledger.ts must hold exactly one TERMINAL copy');
    assert.equal(ledgerHits.filter((h) => h.category === 'LIVE').length, 1, 'voice-inbox-ledger.ts must hold exactly one LIVE copy');
    const glanceHits = scanCopies(readFileSync(join(PA_SRC, 'lib', 'model-router', 'glance.ts'), 'utf8'), cats);
    assert.equal(glanceHits.filter((h) => h.category === 'TERMINAL').length, 1, 'glance.ts must hold exactly one TERMINAL-category scan hit (NOT_LIVE_STATES)');
  });
});
