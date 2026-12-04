/**
 * Copy census (request-status wave 1, WP-02): the task-state categories are
 * declared once in src/ledger.ts — every OTHER literal copy of a full category
 * (all nine states, the live five, the terminal four) is either an import
 * waiting to happen or a deliberate, pinned exception. C1 fails on any copy
 * outside the allowlist below; C2 forces the allowlist to shrink as copies
 * are fixed. Scans top-level src/*.ts (never src/tests), public/*.js and
 * non-test scripts/*.mjs — the scope spec section 3 inventoried.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TASK_STATES, LIVE_TASK_STATE_LIST, TERMINAL_TASK_STATES } from '../ledger.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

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

const ALLOWED: Record<string, Partial<Record<Category, number>> & { why: string }> = {
  'src/ledger.ts': { ALL: 4, why: 'TASK_STATES itself plus the schema and v1->v2 migration CHECK lists (pinned schema text; migrations are history)' },
  'src/thread-status.ts': { LIVE: 1, why: 'LIVE_MEMBER_STATES: ledger.ts imports this module, so a value import back is a load-order cycle; pinned by task-state-spec.test.ts A4' },
  'src/lane-status.ts': { TERMINAL: 1, why: 'computeLaneTaskStatuses filters THREAD-RECORD statuses, not task states (thread-record wave)' },
  'public/app.js': { TERMINAL: 1, why: 'browser script, no import; pinned by sync-twins.test.ts' },
};

const CATS = { all: TASK_STATES, live: LIVE_TASK_STATE_LIST, terminal: TERMINAL_TASK_STATES };

/** The scan scope: top-level src/*.ts, public/*.js and non-test scripts/*.mjs,
 *  as package-relative '/'-separated paths -> hits. */
function scanTree(): Map<string, Array<{ category: Category; line: number }>> {
  const files: string[] = [];
  for (const entry of readdirSync(join(PKG_ROOT, 'src'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.ts')) files.push(join(PKG_ROOT, 'src', entry.name));
  }
  for (const entry of readdirSync(join(PKG_ROOT, 'public'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) files.push(join(PKG_ROOT, 'public', entry.name));
  }
  for (const entry of readdirSync(join(PKG_ROOT, 'scripts'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
      files.push(join(PKG_ROOT, 'scripts', entry.name));
    }
  }
  const hits = new Map<string, Array<{ category: Category; line: number }>>();
  for (const file of files) {
    const rel = relative(PKG_ROOT, file).split(sep).join('/');
    const found = scanCopies(readFileSync(file, 'utf8'), CATS);
    if (found.length > 0) hits.set(rel, found);
  }
  return hits;
}

describe('task-state category copies (request-status wave 1)', () => {
  it('C1: no file outside the allowlist holds a literal copy of a full category', () => {
    const problems: string[] = [];
    for (const [file, hits] of scanTree()) {
      if (file in ALLOWED) continue;
      for (const hit of hits) problems.push(`${file}:${hit.line} ${hit.category}`);
    }
    assert.deepEqual(problems, [], 'unlisted state-category copies (file:line category)');
  });

  it('C2: every allowlisted file holds exactly its listed counts, and nothing more', () => {
    const hits = scanTree();
    const problems: string[] = [];
    for (const [file, entry] of Object.entries(ALLOWED)) {
      const found = hits.get(file) ?? [];
      for (const category of ['ALL', 'LIVE', 'TERMINAL'] as const) {
        const want = entry[category] ?? 0;
        const got = found.filter((h) => h.category === category).length;
        if (got !== want) {
          problems.push(`${file} ${category}: found ${got}, allowed ${want} — ${entry.why}`);
        }
      }
    }
    assert.deepEqual(problems, [], 'allowlist drift (fix the copy, then shrink the list)');
  });
});
