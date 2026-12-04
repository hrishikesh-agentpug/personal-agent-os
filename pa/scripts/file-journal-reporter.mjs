// Custom node:test reporter for the per-file gate journal (2026-11-01
// gateperf wave). The default TAP output hoists top-level tests and carries
// NO per-file entries for green files on Node 22 — per-file verdicts cannot
// be parsed from it. This reporter appends one JSON line per relevant event,
// giving run-tests.mjs a deterministic per-file record. It is INCREMENTAL
// (appendFileSync per event): a tree-killed run leaves the partial file on
// disk, and the next run of the same sha harvests its greens — the same
// durability role the phase journal's tmp+rename plays for whole phases.
//
// Events written (every `file` is normalized with normalizeJournalKey, so the
// producer and the run-tests.mjs parser key files identically):
//   test:pass / test:fail  — per-test events carrying a file path. A
//                            file-level test:fail (non-zero exit, crash) shows
//                            up here with name === basename(file).
//   file:done              — forwarded from node's `test:summary` event that
//                            carries a `file` (emitted once when a file's
//                            process FINISHES; `success` is true only when
//                            every test in it passed). Empirically (Node
//                            22.23): a passing file emits NO file-level
//                            test:pass (its subtests hoist to nesting 0), so
//                            this is the ONLY positive file-completion
//                            signal; a file killed or hung mid-run never
//                            emits it, which is what keeps it from being
//                            journaled green on partial evidence.
//
// Destination: the events file path arrives via PA_FILE_JOURNAL_EVENTS (the
// reporter destination is reserved for yielded output; env survives to the
// node --test child). Runs attached WITHOUT that env var are a no-op, so the
// reporter is safe to register unconditionally.

import { appendFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/** Canonical journal key for a test-file path: path.resolve, realpath when the
 *  path exists (collapses junction / subst spellings such as C:\Users vs
 *  D:\Users), forward slashes, lowercase drive letter. Used identically by
 *  this reporter and by run-tests.mjs. */
export function normalizeJournalKey(p) {
  let abs = resolve(String(p).trim());
  try { abs = realpathSync(abs); } catch { /* absent path: the resolved spelling stands */ }
  return abs.replace(/\\+/g, '/').replace(/^([A-Za-z]):/, (_m, d) => `${d.toLowerCase()}:`);
}

export default async function* fileJournalReporter(source) {
  const out = process.env.PA_FILE_JOURNAL_EVENTS;
  if (!out) {
    // Consume the source so the runner sees a completed reporter; record nothing.
    for await (const _event of source) { /* drain */ }
    return;
  }
  for await (const event of source) {
    const d = event.data || {};
    if (!d.file) continue;
    let line = null;
    if (event.type === 'test:pass' || event.type === 'test:fail') {
      line = { type: event.type, file: normalizeJournalKey(d.file), name: d.name, duration: d.duration };
    } else if (event.type === 'test:summary') {
      line = { type: 'file:done', file: normalizeJournalKey(d.file), success: d.success === true };
    }
    if (!line) continue;
    try {
      appendFileSync(out, JSON.stringify(line) + '\n');
    } catch { /* the journal is best-effort; never break the run */ }
  }
}
