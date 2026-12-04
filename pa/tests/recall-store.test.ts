import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync, unlinkSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { resetRedactCache } from '../src/lib/redact.js';
import {
  ftsSanitize,
  ftsOrForm,
  ftsSpellingVariants,
  ftsSpellingForm,
  clampLimit,
  slugHeading,
  indexRecall,
  rebuildRecall,
  queryRecall,
  type RecallSources,
} from '../src/lib/recall-store.js';

let dir: string;

beforeEach(async () => {
  dir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(dir);
});

function emptySources(): RecallSources {
  return { conversation: null, traces: null, topicBrains: null, kb: null, reviewDigest: null, decisions: null, profile: null };
}

function convTurn(fields: Record<string, unknown>): string {
  return JSON.stringify({ role: 'user', timestamp: '2026-01-01T00:00:00.000Z', thread_id: 1, ...fields }) + '\n';
}

function dbIntrospect(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const docs = db.prepare('SELECT doc_id, source, ts, thread_id, role, title, text FROM docs').all() as Array<{
      doc_id: string;
      source: string;
      ts: string | null;
      thread_id: number | null;
      role: string | null;
      title: string;
      text: string;
    }>;
    return docs;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('pure helpers', () => {
  it('ftsSanitize wraps tokens in double quotes (implicit AND)', async () => {
    assert.equal(ftsSanitize('vendor-neutral based'), '"vendor" "neutral" "based"');
  });

  it('ftsSanitize returns null for empty or punctuation-only input', async () => {
    assert.equal(ftsSanitize(''), null);
    assert.equal(ftsSanitize('   '), null);
    assert.equal(ftsSanitize('...---!!!'), null);
  });

  it('ftsSanitize preserves unicode tokens', async () => {
    assert.equal(ftsSanitize('café naïve'), '"café" "naïve"');
  });

  it('ftsOrForm is null for one token, OR-joined for two or more', async () => {
    assert.equal(ftsOrForm('solo'), null);
    assert.equal(ftsOrForm(''), null);
    assert.equal(ftsOrForm('a b'), '"a" OR "b"');
    assert.equal(ftsOrForm('a b c'), '"a" OR "b" OR "c"');
  });

  it('clampLimit follows the frozen formula exactly', async () => {
    assert.equal(clampLimit(500), 50);
    assert.equal(clampLimit(0), 1);
    assert.equal(clampLimit(undefined), 10);
    assert.equal(clampLimit('7'), 7);
    assert.equal(clampLimit(NaN), 10);
  });

  it('slugHeading collapses non-alnum runs, trims dashes, truncates to 60', async () => {
    assert.equal(slugHeading('Hello, World!'), 'hello-world');
    assert.equal(slugHeading('  --Leading and Trailing--  '), 'leading-and-trailing');
    const long = 'Section '.repeat(20); // well over 60 chars once slugged
    const slug = slugHeading(long);
    assert.ok(slug.length <= 60);
    assert.equal(slug, slugHeading(long).slice(0, 60));
  });
});

describe('spelling tolerance (RG-recall)', () => {
  it('ftsSpellingVariants: colour includes color; short or non-letter tokens give []', async () => {
    assert.ok(ftsSpellingVariants('colour').includes('color'));
    assert.ok(!ftsSpellingVariants('colour').includes('colour'));
    assert.deepEqual(ftsSpellingVariants('wife'), []);
    assert.deepEqual(ftsSpellingVariants('abc12345'), []);
    assert.deepEqual(ftsSpellingVariants('col-or'), []);
    assert.ok(ftsSpellingVariants('zoomcrate').length <= 64);
  });

  it('ftsSpellingForm: null without variants, AND of groups otherwise', async () => {
    assert.equal(ftsSpellingForm('wife'), null);
    const f = ftsSpellingForm('colour wife');
    assert.ok(f !== null && f.startsWith('("colour" OR ') && f.endsWith(' "wife"'));
  });

  function kbSources(files: Record<string, string>): RecallSources {
    const kbDir = join(dir, 'kb');
    mkdirSync(kbDir, { recursive: true });
    for (const [n, c] of Object.entries(files)) writeFileSync(join(kbDir, n), c, 'utf8');
    return { ...emptySources(), kb: { dir: kbDir } };
  }

  it('Colour finds the color KB doc as a spelling-variant rescue; exact color does not', async () => {
    const sources = kbSources({
      'eco.md': '## Family\ncolor — Wife\n',
      'other.md': '## Other\nUnrelated gardening notes\n',
    });
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    const r = await queryRecall(dbPath, sources, { q: 'Colour' });
    assert.equal(r.total, 0);
    assert.equal(r.hits.length, 1);
    assert.equal(r.hits[0].rescue, true);
    assert.ok(r.note && /1 spelling-variant matches/.test(r.note));

    const exact = await queryRecall(dbPath, sources, { q: 'color' });
    assert.equal(exact.hits.length, 1);
    assert.equal(exact.hits[0].rescue, false);
    assert.equal(exact.note, null);

    // known-bad proof: the old exact form returns nothing against the same index
    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = db.prepare('SELECT doc_id FROM docs_fts WHERE docs_fts MATCH ?').all(ftsSanitize('Colour'));
      assert.equal(rows.length, 0);
    } finally {
      db.close();
    }
  });

  it('no spelling rows when the exact AND pass fills the limit', async () => {
    const sources = kbSources({
      'a.md': '## One\nColour one\n',
      'b.md': '## Two\nColour two\n',
      'c.md': '## Three\ncolor three\n',
    });
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);
    const r = await queryRecall(dbPath, sources, { q: 'Colour', limit: 2 });
    assert.equal(r.hits.length, 2);
    assert.ok(r.hits.every((h) => h.rescue === false));
    assert.equal(r.note, null);
  });

  it('thread filter applies to the spelling pass', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    writeFileSync(convLive, convTurn({ text: 'color is my wife', thread_id: 5 }), 'utf8');
    const sources: RecallSources = { ...emptySources(), conversation: { live: convLive, archiveDir: join(dir, 'archive') } };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);
    const other = await queryRecall(dbPath, sources, { q: 'Colour', thread: 9 });
    assert.equal(other.hits.length, 0);
    const same = await queryRecall(dbPath, sources, { q: 'Colour', thread: 5 });
    assert.equal(same.hits.length, 1);
  });

  it('a doc matched by both the spelling form and the OR form appears once; both counts in note', async () => {
    const sources = kbSources({
      'a.md': '## Both\ncolor wife\n',
      'b.md': '## OrOnly\nsomeone wife\n',
    });
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);
    const r = await queryRecall(dbPath, sources, { q: 'Colour wife' });
    const ids = r.hits.map((h) => h.doc_id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(r.hits.length, 2);
    assert.ok(r.hits.every((h) => h.rescue === true));
    assert.ok(r.note && /1 spelling-variant matches/.test(r.note) && /1 .*OR-rescue/.test(r.note) && r.note.includes('; '));
  });
});

// ---------------------------------------------------------------------------
// Query semantics: AND / OR rescue, limit, filters, snippet
// ---------------------------------------------------------------------------

describe('query semantics', () => {
  it('AND pass first, then OR-rescue rows appended with rescue:true and an AND-anchored total', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    const lines = [
      convTurn({ text: 'alpha bravo charlie', thread_id: 1 }), // has BOTH terms
      convTurn({ text: 'alpha only delta', thread_id: 2 }), // has one term
      convTurn({ text: 'bravo only echo', thread_id: 3 }), // has one term
    ];
    writeFileSync(convLive, lines.join(''), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    await indexRecall(join(dir, 'recall.sqlite'), sources);

    const result = await queryRecall(join(dir, 'recall.sqlite'), sources, { q: 'alpha bravo', limit: 5 });
    assert.equal(result.total, 1); // AND-anchored, not the OR count
    assert.equal(result.hits.length, 3); // 1 AND hit + 2 OR-rescue hits
    assert.equal(result.hits[0].rescue, false);
    assert.ok(result.hits.slice(1).every((h) => h.rescue === true));
    assert.ok(result.note && /OR-rescue/.test(result.note));
  });

  it('no rescue rows when the AND pass already fills the limit', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    const lines = [convTurn({ text: 'alpha bravo one' }), convTurn({ text: 'alpha bravo two' })];
    writeFileSync(convLive, lines.join(''), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    await indexRecall(join(dir, 'recall.sqlite'), sources);

    const result = await queryRecall(join(dir, 'recall.sqlite'), sources, { q: 'alpha bravo', limit: 2 });
    assert.equal(result.hits.length, 2);
    assert.ok(result.hits.every((h) => h.rescue === false));
    assert.equal(result.note, null);
  });

  it('limit is clamped to RECALL_MAX_LIMIT and the result reports the clamped value', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    const lines: string[] = [];
    for (let i = 0; i < 5; i++) lines.push(convTurn({ text: `clamptoken row ${i}`, thread_id: i }));
    writeFileSync(convLive, lines.join(''), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    await indexRecall(join(dir, 'recall.sqlite'), sources);

    const result = await queryRecall(join(dir, 'recall.sqlite'), sources, { q: 'clamptoken', limit: 500 });
    assert.equal(result.limit, 50);
    assert.ok(result.hits.length <= 50);
  });

  it('thread / source / role / since / until filters narrow both hits and total', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    const lines = [
      convTurn({ text: 'filtertoken one', role: 'user', thread_id: 100, timestamp: '2026-01-01T00:00:00.000Z' }),
      convTurn({ text: 'filtertoken two', role: 'assistant', thread_id: 100, timestamp: '2026-06-01T00:00:00.000Z' }),
      convTurn({ text: 'filtertoken three', role: 'user', thread_id: 200, timestamp: '2026-03-01T00:00:00.000Z' }),
      // Deliberately near end-of-day to prove the `until` bare-date whole-day-inclusion rule.
      convTurn({ text: 'filtertoken four', role: 'user', thread_id: 300, timestamp: '2026-02-01T23:59:00.000Z' }),
    ];
    writeFileSync(convLive, lines.join(''), 'utf8');

    const tracesLive = join(dir, 'turn-traces.jsonl');
    writeFileSync(
      tracesLive,
      JSON.stringify({
        v: 1,
        run_id: '22222222-2222-2222-2222-222222222222',
        ts_start: '2026-01-01T00:00:00.000Z',
        worker: 'agy',
        origin: 'skill',
        outcome: 'ok',
        exit_code: 0,
        tool_calls: [],
        commands: ['filtertoken command'],
        errors: [],
      }) + '\n',
      'utf8'
    );

    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
      traces: { live: tracesLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    const all = await queryRecall(dbPath, sources, { q: 'filtertoken' });
    assert.equal(all.total, 5); // 4 conversation + 1 trace

    const byThread = await queryRecall(dbPath, sources, { q: 'filtertoken', thread: 100 });
    assert.equal(byThread.total, 2);

    const byRole = await queryRecall(dbPath, sources, { q: 'filtertoken', role: 'user' });
    assert.equal(byRole.total, 3);

    const bySource = await queryRecall(dbPath, sources, { q: 'filtertoken', source: 'trace' });
    assert.equal(bySource.total, 1);
    assert.equal(bySource.hits[0].source, 'trace');

    const bySince = await queryRecall(dbPath, sources, { q: 'filtertoken', since: '2026-02-15' });
    assert.equal(bySince.total, 2); // the March turn and the June turn are both after 2026-02-15

    const byUntil = await queryRecall(dbPath, sources, { q: 'filtertoken', until: '2026-02-01' });
    // Includes the Jan turn AND the 23:59 Feb-1 turn (whole-day inclusion via the 'T99' suffix)
    // AND the trace doc (also ts 2026-01-01), but not March or June.
    assert.equal(byUntil.total, 3);
  });

  it('every hit carries a non-empty snippet bracketed with [ and ]', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    writeFileSync(convLive, convTurn({ text: 'snippettoken visible in context' }), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);
    const result = await queryRecall(dbPath, sources, { q: 'snippettoken' });
    assert.ok(result.hits.length >= 1);
    for (const hit of result.hits) {
      assert.ok(hit.snippet.length > 0);
      assert.ok(hit.snippet.includes('['));
      assert.ok(hit.snippet.includes(']'));
    }
  });
});

// ---------------------------------------------------------------------------
// Conversation cursor: incremental, rotation, torn lines
// ---------------------------------------------------------------------------

describe('conversation cursor', () => {
  it('incremental indexing only adds newly appended lines, with byte-exact offsets for multi-byte text', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    const line1 = convTurn({ text: 'first ascii line', thread_id: 1 });
    writeFileSync(convLive, line1, 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const first = await indexRecall(dbPath, sources);
    assert.equal(first.sources.conversation.added, 1);

    // A multi-byte line (emoji + accented text), then a plain marker line.
    const line2 = convTurn({ text: 'héllo wörld 😀 second line', thread_id: 1 });
    const line3 = convTurn({ text: 'third marker line', thread_id: 1 });
    appendFileSync(convLive, line2 + line3, 'utf8');

    const second = await indexRecall(dbPath, sources);
    assert.equal(second.sources.conversation.added, 2);

    const expectedLine3Offset = Buffer.byteLength(line1, 'utf8') + Buffer.byteLength(line2, 'utf8');
    const found = await queryRecall(dbPath, sources, { q: 'marker' });
    assert.equal(found.hits.length, 1);
    assert.equal(found.hits[0].doc_id, `conv:conversation-history.jsonl:${expectedLine3Offset}`);
    assert.equal(found.hits[0].ref.offset, expectedLine3Offset);
  });

  it('a resume across the JSONL_INDEX_CHUNK_LINES boundary indexes every line exactly once, with no gap or duplicate at the seam (2026-09-27 time-slice fix)', async () => {
    // JSONL_INDEX_CHUNK_LINES is 500. Phase A writes exactly one chunk's worth
    // and indexes it — its cursor lands exactly at the isLast===true boundary,
    // which is the on-disk state a real crash immediately after committing
    // unit 1 would leave behind. Phase B then appends 700 more lines in one
    // shot: a single indexRecall call must now walk BOTH the isLast===false
    // branch (chunk covering the next 500 new lines, whose committed cursor
    // is `lines[i + CHUNK].offset` — the untested arithmetic) and a final
    // isLast===true chunk (200 lines), continuing from Phase A's cursor. If
    // either branch mis-computed its resume offset, or a unit's docs and its
    // cursor ever committed out of step, this would show up as a duplicate or
    // a missing line at 499/500 or 1199/1200 — not just a wrong total.
    const convLive = join(dir, 'conversation-history.jsonl');
    const linesA: string[] = [];
    for (let i = 0; i < 500; i++) linesA.push(convTurn({ text: `crashline${i}`, thread_id: i }));
    writeFileSync(convLive, linesA.join(''), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');

    const phaseA = await indexRecall(dbPath, sources);
    assert.equal(phaseA.sources.conversation.added, 500, 'phase A must index exactly the first chunk');

    const linesB: string[] = [];
    for (let i = 500; i < 1200; i++) linesB.push(convTurn({ text: `crashline${i}`, thread_id: i }));
    appendFileSync(convLive, linesB.join(''), 'utf8');

    const phaseB = await indexRecall(dbPath, sources);
    assert.equal(
      phaseB.sources.conversation.added,
      700,
      'resuming from the committed cursor must add exactly the 700 new lines, not re-add or drop any'
    );

    const docs = dbIntrospect(dbPath).filter((d) => d.source === 'conversation');
    assert.equal(docs.length, 1200, 'total doc count must be exactly 1200 — no dupes, no gaps');
    assert.equal(new Set(docs.map((d) => d.doc_id)).size, 1200, 'every doc_id must be unique');

    // Exact boundary lines: 499/500 is the phase-A/phase-B seam; 500/501 is the
    // isLast===false -> isLast===true chunk seam inside phase B itself.
    for (const n of [0, 499, 500, 501, 999, 1000, 1199]) {
      const hit = await queryRecall(dbPath, sources, { q: `crashline${n}` });
      assert.equal(hit.total, 1, `crashline${n} must appear exactly once, got ${hit.total}`);
    }

    // A third pass over unchanged content must add nothing further.
    const phaseC = await indexRecall(dbPath, sources);
    assert.equal(phaseC.sources.conversation.added, 0);
    assert.equal(phaseC.sources.conversation.updated, 0);
  });

  it('a rotation (file shrinks below the stored offset) resets the cursor to 0 with no duplicate doc_id', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    const lineA = convTurn({ text: 'pre-rotation alpha content' });
    const lineB = convTurn({ text: 'pre-rotation bravo content' });
    writeFileSync(convLive, lineA + lineB, 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);
    assert.ok((await queryRecall(dbPath, sources, { q: 'alpha' })).total >= 1);

    // Simulate rotation: the live file is truncated and rewritten with shorter content
    // whose size is below the previously stored byte offset.
    const shortLine = convTurn({ text: 'post-rotation gamma' });
    writeFileSync(convLive, shortLine, 'utf8');
    assert.ok(shortLine.length < (lineA + lineB).length);

    const reindexed = await indexRecall(dbPath, sources);
    assert.equal(reindexed.sources.conversation.added + reindexed.sources.conversation.updated, 1);

    const gamma = await queryRecall(dbPath, sources, { q: 'gamma' });
    assert.equal(gamma.total, 1);
    assert.equal(gamma.hits[0].doc_id, 'conv:conversation-history.jsonl:0');

    // The old pre-rotation content at offset 0 was replaced, not duplicated.
    const alphaAfter = await queryRecall(dbPath, sources, { q: 'alpha' });
    assert.equal(alphaAfter.total, 0);

    const docs = dbIntrospect(dbPath);
    const offsetZeroDocs = docs.filter((d) => d.doc_id === 'conv:conversation-history.jsonl:0');
    assert.equal(offsetZeroDocs.length, 1); // no duplicate row for the reused doc_id
  });

  it('a final line with no trailing newline is not indexed and the cursor does not advance past it', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    const complete = convTurn({ text: 'complete first line' });
    writeFileSync(convLive, complete, 'utf8');
    // Append a partial line fragment with NO trailing newline.
    const partialFragment = '{"role":"user","text":"tornlinetoken incomple';
    appendFileSync(convLive, partialFragment, 'utf8');

    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const first = await indexRecall(dbPath, sources);
    assert.equal(first.sources.conversation.added, 1); // only the complete line

    const notYet = await queryRecall(dbPath, sources, { q: 'tornlinetoken' });
    assert.equal(notYet.total, 0);

    // Complete the line.
    const rest = 'te", "timestamp":"2026-01-01T00:05:00.000Z", "thread_id": 1}\n';
    appendFileSync(convLive, rest, 'utf8');
    const second = await indexRecall(dbPath, sources);
    assert.equal(second.sources.conversation.added, 1); // indexed exactly once

    const now = await queryRecall(dbPath, sources, { q: 'tornlinetoken' });
    assert.equal(now.total, 1);
  });
});

// ---------------------------------------------------------------------------
// Markdown re-section (brain source)
// ---------------------------------------------------------------------------

describe('markdown re-section (brain source)', () => {
  it('a heading rename removes the old section doc and adds the new one; an unchanged file adds nothing; a deleted file removes its docs', async () => {
    const topicDir = join(dir, 'topic-brains', '77_88'); // WP-6 C20: operator-grammar dir name
    mkdirSync(topicDir, { recursive: true });
    const brainPath = join(topicDir, 'BRAIN.md');
    writeFileSync(
      brainPath,
      '# mytopic\n\n## Section One\nbody one uniquetoken1\n\n## Section Two\nbody two uniquetoken2\n',
      'utf8'
    );
    const sources: RecallSources = { ...emptySources(), topicBrains: { dir: join(dir, 'topic-brains') } };
    const dbPath = join(dir, 'recall.sqlite');

    const first = await indexRecall(dbPath, sources);
    assert.equal(first.sources.brain.added, 2);
    assert.equal((await queryRecall(dbPath, sources, { q: 'uniquetoken1' })).total, 1);
    assert.equal((await queryRecall(dbPath, sources, { q: 'uniquetoken2' })).total, 1);

    // Unchanged file: re-indexing adds nothing.
    const unchanged = await indexRecall(dbPath, sources);
    assert.deepEqual(
      { added: unchanged.sources.brain.added, updated: unchanged.sources.brain.updated, deleted: unchanged.sources.brain.deleted },
      { added: 0, updated: 0, deleted: 0 }
    );

    // Rename "Section Two" -> a different heading (different slug).
    writeFileSync(
      brainPath,
      '# mytopic\n\n## Section One\nbody one uniquetoken1\n\n## Section Two Renamed\nbody two uniquetoken2\n',
      'utf8'
    );
    const renamed = await indexRecall(dbPath, sources);
    assert.equal(renamed.sources.brain.added, 1); // section-two-renamed
    assert.equal(renamed.sources.brain.updated, 1); // section-one round-trips
    assert.equal(renamed.sources.brain.deleted, 1); // old section-two gone

    const renamedHit = await queryRecall(dbPath, sources, { q: 'uniquetoken2' });
    assert.equal(renamedHit.total, 1);
    assert.equal(renamedHit.hits[0].title, 'Section Two Renamed');

    // Delete the file entirely.
    unlinkSync(brainPath);
    const afterDelete = await indexRecall(dbPath, sources);
    assert.equal(afterDelete.sources.brain.deleted, 2);
    assert.equal((await queryRecall(dbPath, sources, { q: 'uniquetoken1' })).total, 0);
    assert.equal((await queryRecall(dbPath, sources, { q: 'uniquetoken2' })).total, 0);
  });
});

// ---------------------------------------------------------------------------
// Trace doc
// ---------------------------------------------------------------------------

describe('trace doc', () => {
  it('one turn-traces.jsonl line becomes one doc whose text carries tool names, commands and errors', async () => {
    const tracesLive = join(dir, 'turn-traces.jsonl');
    const runId = '33333333-3333-3333-3333-333333333333';
    writeFileSync(
      tracesLive,
      JSON.stringify({
        v: 1,
        run_id: runId,
        ts_start: '2026-08-24T00:00:00.000Z',
        worker: 'agy',
        origin: 'skill',
        outcome: 'ok',
        exit_code: 0,
        thread_id: 42,
        tool_calls: [{ n: 1, name: 'run_command', arg: 'npm test', ok: true }],
        commands: ['npm test'],
        files: ['C:/example-checkout/pa/src/worker-exec.ts'],
        errors: ['boom: something failed'],
      }) + '\n',
      'utf8'
    );
    const sources: RecallSources = {
      ...emptySources(),
      traces: { live: tracesLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    for (const term of ['run_command', 'npm', 'boom']) {
      const result = await queryRecall(dbPath, sources, { q: term });
      assert.equal(result.total, 1, `expected exactly 1 hit for "${term}"`);
      assert.equal(result.hits[0].doc_id, `trace:${runId}`);
    }

    const docs = dbIntrospect(dbPath);
    const traceDoc = docs.find((d) => d.doc_id === `trace:${runId}`)!;
    assert.ok(traceDoc);
    assert.equal(traceDoc.thread_id, 42);
    assert.equal(traceDoc.role, null);
    // ref_json (not directly readable via dbIntrospect's projection) must NOT retain the
    // text-derived arrays — verified through the module's public query result instead.
    const hit = (await queryRecall(dbPath, sources, { q: 'run_command' })).hits[0];
    assert.ok(!('tool_calls' in hit.ref));
    assert.ok(!('commands' in hit.ref));
    assert.ok(!('errors' in hit.ref));
    assert.equal(hit.ref.worker, 'agy');
  });
});

// ---------------------------------------------------------------------------
// Absent sources
// ---------------------------------------------------------------------------

describe('absent sources', () => {
  it('a null source and a missing live file both produce no error and no docs', async () => {
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: join(dir, 'does-not-exist.jsonl'), archiveDir: join(dir, 'does-not-exist-archive') },
      kb: null,
    };
    const dbPath = join(dir, 'recall.sqlite');
    const result = await indexRecall(dbPath, sources);
    assert.equal(result.sources.conversation.added, 0);
    assert.equal(result.sources.conversation.updated, 0);
    assert.equal(result.sources.conversation.deleted, 0);
    assert.ok(!('kb' in result.sources));
    assert.ok(!('trace' in result.sources));
    assert.ok(!('brain' in result.sources));
    assert.ok(!('review' in result.sources));
  });
});

// ---------------------------------------------------------------------------
// Rebuild
// ---------------------------------------------------------------------------

describe('rebuild', () => {
  it('rebuildRecall reproduces the same doc count and doc_id set as the original index', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    writeFileSync(
      convLive,
      [convTurn({ text: 'rebuild alpha' }), convTurn({ text: 'rebuild bravo' })].join(''),
      'utf8'
    );
    const topicDir = join(dir, 'topic-brains', '7_7'); // WP-6 C20: operator-grammar dir name
    mkdirSync(topicDir, { recursive: true });
    writeFileSync(join(topicDir, 'BRAIN.md'), '## Only Section\nrebuild charlie content\n', 'utf8');

    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
      topicBrains: { dir: join(dir, 'topic-brains') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);
    const before = dbIntrospect(dbPath)
      .map((d) => d.doc_id)
      .sort();

    await rebuildRecall(dbPath, sources);
    const after = dbIntrospect(dbPath)
      .map((d) => d.doc_id)
      .sort();

    assert.deepEqual(after, before);
    assert.ok(before.length >= 3);
  });
});

// ---------------------------------------------------------------------------
// Foreign schema
// ---------------------------------------------------------------------------

describe('foreign schema', () => {
  it('a DB with schema_version=99 is rebuilt rather than thrown on', async () => {
    const dbPath = join(dir, 'recall.sqlite');
    const foreign = new Database(dbPath);
    foreign.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      INSERT INTO meta (k, v) VALUES ('schema_version', '99');`);
    foreign.close();

    const convLive = join(dir, 'conversation-history.jsonl');
    writeFileSync(convLive, convTurn({ text: 'foreign schema recovers' }), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };

    await assert.doesNotReject(() => indexRecall(dbPath, sources));

    const check = new Database(dbPath, { readonly: true });
    const row = check.prepare(`SELECT v FROM meta WHERE k = 'schema_version'`).get() as { v: string };
    check.close();
    assert.equal(row.v, '1');
    assert.equal((await queryRecall(dbPath, sources, { q: 'foreign' })).total, 1);
  });
});

// ---------------------------------------------------------------------------
// Refresh gating
// ---------------------------------------------------------------------------

describe('refresh gating', () => {
  it('a fresh cursor skips the incremental pass; a forced-stale threshold triggers one', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    writeFileSync(convLive, convTurn({ text: 'refresh gating token' }), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources); // sets the cursor's updated_at to "now"

    const fresh = await queryRecall(dbPath, sources, { q: 'refresh' }, 10 * 60 * 1000);
    assert.equal(fresh.indexed, null);

    const stale = await queryRecall(dbPath, sources, { q: 'refresh' }, 0);
    assert.notEqual(stale.indexed, null);
  });
});

// ---------------------------------------------------------------------------
// Redaction (C19 global rule: "every new outbound string passes
// redactSecrets"). NOT in §3.3's named test list or Tests section — the
// dispatch message asked for it explicitly and R3 assigns trace-object
// redaction to WP-A and recall OUTPUT-PATH redaction to WP-D, leaving
// index-time redaction of markdown/conversation text unassigned. Reported
// as a spec gap; implemented defensively here since it is cheap, matches
// C19's unqualified wording, and R3's WP-D redaction is idempotent against
// text already redacted at index time.
// ---------------------------------------------------------------------------

describe('redaction (spec-gap defensive test — see report)', () => {
  it('a planted secrets.env value is redacted out of indexed title/text before it reaches a query result', async () => {
    await createTempSecrets(dir, 'MY_SECRET_TOKEN=abcdefgh12345678\n');
    resetRedactCache();

    const convLive = join(dir, 'conversation-history.jsonl');
    writeFileSync(convLive, convTurn({ text: 'leaked token abcdefgh12345678 in the clear' }), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    const docs = dbIntrospect(dbPath);
    assert.equal(docs.length, 1);
    assert.ok(docs[0].text.includes('<redacted:'));
    assert.ok(!docs[0].text.includes('abcdefgh12345678'));

    const result = await queryRecall(dbPath, sources, { q: 'leaked' });
    assert.equal(result.total, 1);
    assert.ok(!result.hits[0].snippet.includes('abcdefgh12345678'));

    resetRedactCache();
  });
});

// ---------------------------------------------------------------------------
// Decision source (AI-164, §3.3/C-tests)
// ---------------------------------------------------------------------------

describe('decision source', () => {
  it('fixture helper creates decisions.sqlite with 2 synthetic rows', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const db = new Database(decisionsDb);
    try {
      // Create schema (§2.1 verbatim)
      db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS decisions_fts USING fts5(decision_id UNINDEXED, request_excerpt, decision, rationale);
CREATE INDEX IF NOT EXISTS decisions_thread_ts ON decisions(thread_id, ts);
CREATE INDEX IF NOT EXISTS decisions_chat_msg  ON decisions(chat_id, message_id);
      `);

      // Insert 2 synthetic rows
      const insert = db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, alternatives, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run('d-202608271200-ab12cd34ef56', 'skill', 'daily-mail-brief', 'Synthetic Sender - quarterly statement', 'excluded', 'Duplicate of an already-included thread', '["included"]', 4242, '2026-08-27T12:00:00.000Z', '2026-08-27T12:00:00.000Z');
      insert.run('d-202608271201-cd34ef56ab12', 'bot', 'reminders', 'synthetic reminder', 'snoozed 1 h', 'User deferred from keyboard', '["done"]', 9999, '2026-08-27T12:01:00.000Z', '2026-08-27T12:01:00.000Z');

      // Verify rows exist
      const rows = db.prepare('SELECT COUNT(*) as c FROM decisions').get() as { c: number };
      assert.equal(rows.c, 2);
    } finally {
      db.close();
    }
  });

  it('index creates 2 docs with decision:<id> doc_id, source=decisions, and rationale in text', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const db = new Database(decisionsDb);
    try {
      db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      const insert = db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, alternatives, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run('d-202608271200-ab12cd34ef56', 'skill', 'daily-mail-brief', 'Synthetic Sender - quarterly statement', 'excluded', 'Duplicate of an already-included thread', '["included"]', 4242, '2026-08-27T12:00:00.000Z', '2026-08-27T12:00:00.000Z');
      insert.run('d-202608271201-cd34ef56ab12', 'bot', 'reminders', 'synthetic reminder', 'snoozed 1 h', 'User deferred from keyboard', '["done"]', 9999, '2026-08-27T12:01:00.000Z', '2026-08-27T12:01:00.000Z');
    } finally {
      db.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: decisionsDb },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const r = await indexRecall(dbPath, sources);
    assert.equal(r.ok, true);
    assert.equal(r.indexed?.added, 2);

    const docs = dbIntrospect(dbPath);
    assert.equal(docs.length, 2);

    const doc1 = docs.find((d) => d.doc_id === 'decision:d-202608271200-ab12cd34ef56');
    assert.ok(doc1);
    assert.equal(doc1.source, 'decisions');
    assert.equal(doc1.thread_id, 4242);
    assert.ok(doc1.text.includes('Duplicate of an already-included thread'));
    // alternatives arrive as a JSON TEXT string from the raw SELECT — the doc
    // text must carry the parsed entries (the dropped-alternatives regression).
    assert.ok(doc1.text.includes('included'), `alternatives entry missing from doc text: ${doc1.text}`);

    const doc2 = docs.find((d) => d.doc_id === 'decision:d-202608271201-cd34ef56ab12');
    assert.ok(doc2);
    assert.equal(doc2.source, 'decisions');
    assert.equal(doc2.thread_id, 9999);
    assert.ok(doc2.text.includes('User deferred from keyboard'));
  });

  it('queryRecall with source=decisions returns decision docs and total reflects filter', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const db = new Database(decisionsDb);
    try {
      db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('d-202608271200-ab12cd34ef56', 'skill', 'daily-mail-brief', 'quarterly statement', 'excluded', 'Duplicate of thread', 4242, '2026-08-27T12:00:00.000Z', '2026-08-27T12:00:00.000Z');
    } finally {
      db.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: decisionsDb },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    const result = await queryRecall(dbPath, sources, { q: 'quarterly', source: 'decisions' });
    assert.equal(result.ok, true);
    assert.equal(result.total, 1);
    assert.equal(result.hits[0].source, 'decisions');
    assert.ok(result.hits[0].snippet.includes('Duplicate'));
  });

  it('incremental: insert a 3rd row, re-index ⇒ added=1, first two docs not re-upserted', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const db = new Database(decisionsDb);
    try {
      db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      const insert = db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run('d-202608271200-ab12cd34ef56', 'skill', 'daily-mail-brief', 'first', 'excluded', 'rationale one', 4242, '2026-08-27T12:00:00.000Z', '2026-08-27T12:00:00.000Z');
      insert.run('d-202608271201-cd34ef56ab12', 'bot', 'reminders', 'second', 'snoozed', 'rationale two', 9999, '2026-08-27T12:01:00.000Z', '2026-08-27T12:01:00.000Z');
    } finally {
      db.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: decisionsDb },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const r1 = await indexRecall(dbPath, sources);
    assert.equal(r1.indexed?.added, 2);

    // Insert 3rd row
    const db2 = new Database(decisionsDb);
    try {
      db2.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('d-202608271202-ef56ab12cd34', 'skill', 'travel-butler', 'third', 'proposed', 'rationale three', 4242, '2026-08-27T12:02:00.000Z', '2026-08-27T12:02:00.000Z');
    } finally {
      db2.close();
    }

    const r2 = await indexRecall(dbPath, sources);
    assert.equal(r2.indexed?.added, 1);
    assert.equal(r2.indexed?.updated, 0);
    assert.equal(r2.sources.decisions?.added, 1);
    assert.equal(r2.sources.decisions?.updated, 0);
  });

  it('reset rule: rebuild decisions DB with lower rowids ⇒ next pass resets and re-indexes without duplicates', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const db = new Database(decisionsDb);
    try {
      db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('d-202608271200-ab12cd34ef56', 'skill', 'daily-mail-brief', 'old row', 'excluded', 'rationale', 4242, '2026-08-27T12:00:00.000Z', '2026-08-27T12:00:00.000Z');
    } finally {
      db.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: decisionsDb },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const r1 = await indexRecall(dbPath, sources);
    assert.equal(r1.indexed?.added, 1);

    // Recreate DB (simulating recreation) - rowids reset to 1
    const db2 = new Database(decisionsDb);
    try {
      db2.exec('DROP TABLE IF EXISTS decisions');
      db2.exec(`
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      db2.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('d-202608271201-cd34ef56ab12', 'bot', 'reminders', 'new row', 'snoozed', 'new rationale', 9999, '2026-08-27T12:01:00.000Z', '2026-08-27T12:01:00.000Z');
    } finally {
      db2.close();
    }

    const r2 = await indexRecall(dbPath, sources);
    assert.equal(r2.indexed?.added, 1);
    const docs = dbIntrospect(dbPath);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].doc_id, 'decision:d-202608271201-cd34ef56ab12');
  });

  it('caught-up decisions DB: second pass over unchanged data adds 0, updates 0, deletes 0', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const db = new Database(decisionsDb);
    try {
      db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      const insert = db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run('d-202609271200-aa11bb22cc33', 'skill', 'daily-mail-brief', 'first', 'excluded', 'rationale one', 4242, '2026-09-27T12:00:00.000Z', '2026-09-27T12:00:00.000Z');
      insert.run('d-202609271201-bb22cc33dd44', 'bot', 'reminders', 'second', 'snoozed', 'rationale two', 9999, '2026-09-27T12:01:00.000Z', '2026-09-27T12:01:00.000Z');
    } finally {
      db.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: decisionsDb },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const r1 = await indexRecall(dbPath, sources);
    assert.equal(r1.sources.decisions?.added, 2);
    assert.equal(r1.sources.decisions?.deleted, 0);

    // Nothing changed in the decisions store between passes.
    const r2 = await indexRecall(dbPath, sources);
    assert.equal(r2.sources.decisions?.added, 0);
    assert.equal(r2.sources.decisions?.updated, 0);
    assert.equal(r2.sources.decisions?.deleted, 0);

    const docs = dbIntrospect(dbPath);
    assert.equal(docs.length, 2);
  });

  it('reset rule: recreated DB with SAME max rowid but different content resets and indexes the new row', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const schema = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
    `;
    const db = new Database(decisionsDb);
    try {
      db.exec(schema);
      db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('d-202609271200-aa11bb22cc33', 'skill', 'daily-mail-brief', 'old row', 'excluded', 'rationale', 4242, '2026-09-27T12:00:00.000Z', '2026-09-27T12:00:00.000Z');
    } finally {
      db.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: decisionsDb },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const r1 = await indexRecall(dbPath, sources);
    assert.equal(r1.indexed?.added, 1);

    // Recreate the DB with the SAME max rowid (1 row) but different content —
    // the reset must trigger on content mismatch, not just a rowid drop.
    const db2 = new Database(decisionsDb);
    try {
      db2.exec('DROP TABLE IF EXISTS decisions');
      db2.exec(schema);
      db2.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('d-202609271205-dd44ee55ff66', 'bot', 'reminders', 'brand new row', 'snoozed', 'new rationale', 9999, '2026-09-27T12:05:00.000Z', '2026-09-27T12:05:00.000Z');
    } finally {
      db2.close();
    }

    const r2 = await indexRecall(dbPath, sources);
    assert.equal(r2.indexed?.added, 1);
    const docs = dbIntrospect(dbPath);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].doc_id, 'decision:d-202609271205-dd44ee55ff66');
  });

  it('legacy cursor without a hash resets exactly once, then is stable', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const db = new Database(decisionsDb);
    try {
      db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('d-202609271200-aa11bb22cc33', 'skill', 'daily-mail-brief', 'first', 'excluded', 'rationale one', 4242, '2026-09-27T12:00:00.000Z', '2026-09-27T12:00:00.000Z');
    } finally {
      db.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: decisionsDb },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const r1 = await indexRecall(dbPath, sources);
    assert.equal(r1.sources.decisions?.added, 1);

    // Simulate a cursor written by pre-fingerprint code: {rowid: 1}, no hash.
    const recallDb = new Database(dbPath);
    try {
      const cursorKey = `rowid:${decisionsDb}`;
      recallDb
        .prepare('UPDATE cursors SET cursor_json = ? WHERE source = ?')
        .run(JSON.stringify({ rowid: 1 }), cursorKey);
    } finally {
      recallDb.close();
    }

    // Pass over a legacy cursor with nothing new in the store: the reset
    // path runs once (delete + re-add the same row), never a duplicate.
    const r2 = await indexRecall(dbPath, sources);
    assert.equal(r2.sources.decisions?.added, 1);
    assert.equal(r2.sources.decisions?.deleted, 1);
    const docsAfterR2 = dbIntrospect(dbPath);
    assert.equal(docsAfterR2.length, 1);

    // Now that a hash has been stored, the next pass over the same
    // unchanged store must be stable (no more resets).
    const r3 = await indexRecall(dbPath, sources);
    assert.equal(r3.sources.decisions?.added, 0);
    assert.equal(r3.sources.decisions?.updated, 0);
    assert.equal(r3.sources.decisions?.deleted, 0);
  });

  it('absent DB: decisions source with nonexistent dbPath ⇒ no error, zero docs', async () => {
    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: join(dir, 'does-not-exist.sqlite') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    const r = await indexRecall(dbPath, sources);
    assert.equal(r.ok, true);
    assert.equal(r.indexed?.added, 0);
    assert.equal(r.indexed?.updated, 0);
    assert.equal(r.indexed?.deleted, 0);
  });

  it('immutability: filling outcome/reaction on an indexed row, re-index ⇒ text unchanged, ref_json is first-index snapshot', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const db = new Database(decisionsDb);
    try {
      db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      db.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, thread_id, ts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('d-202608271200-ab12cd34ef56', 'skill', 'daily-mail-brief', 'test', 'excluded', 'rationale', 4242, '2026-08-27T12:00:00.000Z', '2026-08-27T12:00:00.000Z');
    } finally {
      db.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      decisions: { dbPath: decisionsDb },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    // Fill outcome/reaction in decisions DB
    const db2 = new Database(decisionsDb);
    try {
      db2.prepare('UPDATE decisions SET outcome = ?, reaction = ?, updated_at = ? WHERE decision_id = ?')
        .run('approved', '👍', '2026-08-27T12:05:00.000Z', 'd-202608271200-ab12cd34ef56');
    } finally {
      db2.close();
    }

    // Re-index
    await indexRecall(dbPath, sources);

    const docs = dbIntrospect(dbPath);
    assert.equal(docs.length, 1);
    const doc = docs[0];

    // text should NOT contain outcome/reaction (immutable fields only)
    assert.ok(!doc.text.includes('approved'));
    assert.ok(!doc.text.includes('👍'));

    // ref_json should be the first-index snapshot (outcome/reaction are NULL in snapshot)
    const ref = JSON.parse(doc.title?.includes('daily-mail-brief') ? '{}' : '{}');
    const recallDb = new Database(dbPath);
    try {
      const row = recallDb.prepare('SELECT ref_json FROM docs WHERE doc_id = ?').get('decision:d-202608271200-ab12cd34ef56') as { ref_json: string };
      const refJson = JSON.parse(row.ref_json);
      assert.equal(refJson.outcome, null);
      assert.equal(refJson.reaction, null);
    } finally {
      recallDb.close();
    }
  });
});

// ---------------------------------------------------------------------------
// profile source (WP-8, OD-3): interests / preferences / live history from
// ~/.pa/data/profile.json (or PA_PROFILE_PATH) become recallable.
// ---------------------------------------------------------------------------

describe('profile source (WP-8)', () => {
  function writeProfile(fields: Record<string, unknown>): string {
    const profileFile = join(dir, 'data', 'profile.json');
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(profileFile, JSON.stringify(fields, null, 2), 'utf8');
    return profileFile;
  }

  it('indexes an interest term and a preference value as searchable docs', async () => {
    const profileFile = writeProfile({
      interests: ['Alpine stays above 2000m', 'Agentic AI tooling'],
      preferences: { travel: { stay_style: 'Luxury Alpine' } },
      history: [],
    });
    const sources: RecallSources = { ...emptySources(), profile: { path: profileFile } };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    const docs = dbIntrospect(dbPath);
    assert.deepEqual(
      docs.map((d) => d.doc_id).sort(),
      ['profile:interest:0', 'profile:interest:1', 'profile:preference:travel'],
    );

    const hit = await queryRecall(dbPath, sources, { q: 'Alpine', limit: 10, source: 'profile' });
    assert.equal(hit.total, 2, 'interest:0 + the nested preference value carry "Alpine"; interest:1 does not');
  });

  it('superseded history rows are absent while live rows index with valid_from as ts', async () => {
    const profileFile = writeProfile({
      interests: [],
      preferences: {},
      history: [
        { update: 'Live fact about orchids', valid_from: '2026-09-01', valid_until: null, key: 'live-1', superseded_by: null },
        { update: 'Superseded fact about orchids', valid_from: '2026-08-01', valid_until: '2026-09-01', key: 'old-1', superseded_by: 'live-1' },
      ],
    });
    const sources: RecallSources = { ...emptySources(), profile: { path: profileFile } };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    const docs = dbIntrospect(dbPath);
    assert.deepEqual(docs.map((d) => d.doc_id), ['profile:history:0'],
      'the superseded row must never index — only the live one');
    assert.equal(docs[0].ts, '2026-09-01', 'valid_from rides the row ts');

    const hit = await queryRecall(dbPath, sources, { q: 'orchids', limit: 10, source: 'profile' });
    assert.equal(hit.total, 1);
    assert.ok(hit.hits[0].snippet.includes('Live fact'));
  });

  it('a missing profile file yields zero rows and never throws', async () => {
    const sources: RecallSources = { ...emptySources(), profile: { path: join(dir, 'data', 'absent.json') } };
    const dbPath = join(dir, 'recall.sqlite');
    const stats = await indexRecall(dbPath, sources);
    assert.equal(stats.sources.profile?.added ?? 0, 0);
    assert.deepEqual(dbIntrospect(dbPath), []);
    const hit = await queryRecall(dbPath, sources, { q: 'anything', limit: 5, source: 'profile' });
    assert.equal(hit.total, 0);
  });

  it('a planted secrets.env value inside a preference is redacted before it reaches the store', async () => {
    await createTempSecrets(dir, 'MY_SECRET_TOKEN=abcdefgh12345678\n');
    resetRedactCache();
    const profileFile = writeProfile({
      interests: [],
      preferences: { api: 'abcdefgh12345678' },
      history: [],
    });
    const sources: RecallSources = { ...emptySources(), profile: { path: profileFile } };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);

    const docs = dbIntrospect(dbPath);
    assert.equal(docs.length, 1);
    assert.ok(!docs[0].text.includes('abcdefgh12345678'));
    resetRedactCache();
  });
});

// ---------------------------------------------------------------------------
// 2026-09-27 in-loop freeze regression: a fixed row-count unit bounds OP
// COUNT, not WALL TIME. The prior fix (commit 4bc6243) split each source into
// 500-row/500-line transactions with a yield between them — enough under the
// unloaded benchmark (~6.8ms/op), but live catchup-loop measurements under
// real machine load found ~127ms/op, so a single 500-row chunk still ran
// ~63s synchronously and stalled the loop's blackboard heartbeat past the
// watchdog's kill threshold. This test simulates that per-op slowdown with a
// SQLite trigger (no real disk contention needed) and asserts a bound on the
// longest gap between event-loop turns — the failure mode a bare
// "did >=N turns happen" count (recall-yield.test.ts) cannot see, since a
// pass chunked at a fixed row count still yields BETWEEN chunks even when one
// chunk's own duration is unbounded.
// ---------------------------------------------------------------------------
describe('unit time budget under load (2026-09-27 catchup-loop freeze regression)', () => {
  it('bounds the longest event-loop gap even when per-row writes are slow', async () => {
    const decisionsDb = join(dir, 'decisions.sqlite');
    const ROWS = 250; // well under DECISIONS_CHUNK_ROWS (500) — the whole set
    // fits in ONE row-count-bounded chunk, so only a time budget can split it.
    const ddb = new Database(decisionsDb);
    try {
      ddb.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE decisions (
  decision_id     TEXT PRIMARY KEY,
  refId           TEXT,
  session_id      TEXT,
  thread_id       INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('skill','bot')),
  skill           TEXT,
  request_excerpt TEXT NOT NULL,
  context_refs    TEXT,
  decision        TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  alternatives    TEXT,
  outcome         TEXT,
  reaction        TEXT,
  chat_id         INTEGER,
  message_id      INTEGER,
  ts              TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
      `);
      const insert = ddb.prepare(`
INSERT INTO decisions (decision_id, source, skill, request_excerpt, decision, rationale, alternatives, thread_id, ts, updated_at)
VALUES (?, 'bot', 'test', ?, ?, ?, '[]', 1, ?, ?)
      `);
      for (let i = 0; i < ROWS; i++) {
        insert.run(
          `d-${i}`,
          `synthetic excerpt ${i}`,
          `synthetic decision ${i}`,
          `synthetic rationale ${i}`,
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z'
        );
      }
    } finally {
      ddb.close();
    }

    const dbPath = join(dir, 'recall.sqlite');
    // Pre-create recall.sqlite with the SAME schema indexRecall's
    // ensureSchemaCurrent expects (schema_version already '1'), plus a
    // trigger that burns CPU synchronously on every doc insert — simulating
    // the live per-op slowdown without needing real disk contention.
    // ensureSchemaCurrent only rebuilds on a schema_version mismatch, so this
    // trigger survives into indexRecall's own openStore() call.
    const rdb = new Database(dbPath);
    try {
      rdb.pragma('journal_mode = WAL');
      rdb.exec(`
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (
  doc_id    TEXT PRIMARY KEY,
  source    TEXT NOT NULL,
  ref_json  TEXT NOT NULL,
  ts        TEXT,
  thread_id INTEGER,
  role      TEXT,
  title     TEXT NOT NULL DEFAULT '',
  text      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS docs_source_ts ON docs(source, ts);
CREATE INDEX IF NOT EXISTS docs_thread_ts ON docs(thread_id, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(doc_id UNINDEXED, title, text);
CREATE TABLE IF NOT EXISTS cursors (
  source      TEXT PRIMARY KEY,
  cursor_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
INSERT OR REPLACE INTO meta (k, v) VALUES ('schema_version', '1');
CREATE TRIGGER IF NOT EXISTS slow_burn_on_insert AFTER INSERT ON docs BEGIN
  SELECT count(*) FROM (
    WITH RECURSIVE burn(x) AS (
      SELECT 1 UNION ALL SELECT x + 1 FROM burn WHERE x < 60000
    ) SELECT x FROM burn
  );
END;
      `);
    } finally {
      rdb.close();
    }

    const sources: RecallSources = { ...emptySources(), decisions: { dbPath: decisionsDb } };

    let lastTick = Date.now();
    let maxGapMs = 0;
    let pumping = true;
    const pump = (): void => {
      if (!pumping) return;
      const now = Date.now();
      maxGapMs = Math.max(maxGapMs, now - lastTick);
      lastTick = now;
      setImmediate(pump);
    };
    lastTick = Date.now();
    setImmediate(pump);

    const result = await indexRecall(dbPath, sources);
    pumping = false;

    assert.equal(result.ok, true);
    assert.equal(result.indexed?.added, ROWS, JSON.stringify(result));
    assert.ok(
      maxGapMs < 3_000,
      `a single indexing unit blocked the event loop for ${maxGapMs}ms — a fixed ` +
        `row-count unit (DECISIONS_CHUNK_ROWS) does not bound wall time once per-row ` +
        `cost rises under load. The 2026-09-27 catchup-loop freeze measured ~127ms/op ` +
        `live vs ~6.8ms unloaded: a 500-row chunk at that live rate runs ~63s ` +
        `synchronously, well past the 60s heartbeat-renewal interval and the 300s ` +
        `watchdog kill threshold. Expected a per-unit time budget to break the chunk ` +
        `up mid-way and yield, keeping every gap well under those bounds.`
    );
  });
});

describe('JSONL unit error handling (2026-09-27 unit-time-budget refactor regression)', () => {
  it('a buildDoc/upsertDoc failure propagates and rolls back, instead of being silently swallowed as a torn line', async () => {
    // The 2026-09-27 refactor that added the per-unit wall-clock budget
    // rewrote the chunk's inner for-loop into a while-loop and, in doing so,
    // widened the try/catch meant ONLY for JSON.parse to also cover
    // buildDoc()+upsertDoc(). A poison-pill AFTER INSERT trigger simulates a
    // real upsertDoc failure (SQLITE_BUSY, disk-full, a schema/trigger error)
    // without needing real disk contention — same technique the wall-time
    // budget test above uses for slow ops.
    const convLive = join(dir, 'conversation-history.jsonl');
    writeFileSync(
      convLive,
      convTurn({ text: 'POISON_MARKER' }) + convTurn({ text: 'clean text that must never be reached' }),
      'utf8'
    );

    const dbPath = join(dir, 'recall.sqlite');
    const rdb = new Database(dbPath);
    try {
      rdb.pragma('journal_mode = WAL');
      rdb.exec(`
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (
  doc_id    TEXT PRIMARY KEY,
  source    TEXT NOT NULL,
  ref_json  TEXT NOT NULL,
  ts        TEXT,
  thread_id INTEGER,
  role      TEXT,
  title     TEXT NOT NULL DEFAULT '',
  text      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS docs_source_ts ON docs(source, ts);
CREATE INDEX IF NOT EXISTS docs_thread_ts ON docs(thread_id, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(doc_id UNINDEXED, title, text);
CREATE TABLE IF NOT EXISTS cursors (
  source      TEXT PRIMARY KEY,
  cursor_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
INSERT OR REPLACE INTO meta (k, v) VALUES ('schema_version', '1');
CREATE TRIGGER IF NOT EXISTS poison_guard AFTER INSERT ON docs
WHEN NEW.text = 'POISON_MARKER'
BEGIN
  SELECT RAISE(ABORT, 'simulated upsertDoc failure');
END;
      `);
    } finally {
      rdb.close();
    }

    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };

    // Must reject, not resolve ok:true — a widened catch resolves ok:true
    // with the poisoned row silently dropped and the cursor advanced past
    // BOTH lines (permanent, silent data loss on a transient/real failure).
    await assert.rejects(() => indexRecall(dbPath, sources), /simulated upsertDoc failure/);

    // The transaction must have rolled back: no doc for either line landed,
    // and the cursor must not have advanced past the poisoned line (so a
    // retry next pass re-attempts it instead of skipping it forever).
    const docs = dbIntrospect(dbPath);
    assert.equal(docs.length, 0, `expected no docs committed on rollback, got ${JSON.stringify(docs)}`);

    const rdb2 = new Database(dbPath, { readonly: true });
    try {
      const cur = rdb2.prepare('SELECT cursor_json FROM cursors').all() as Array<{ cursor_json: string }>;
      assert.equal(cur.length, 0, `expected no committed cursor on rollback, got ${JSON.stringify(cur)}`);
    } finally {
      rdb2.close();
    }
  });
});

// ---------------------------------------------------------------------------
// BUGWAVE WP8 — AI-341: stale-cursor refresh. The unchanged-file fast path
// (:707 class) used to return WITHOUT refreshing its cursor, so a quiet
// md-only store froze MIN(updated_at) at the first index time and every query
// after the TTL re-ran a full source pass (the ~105s class). The fix stamps a
// `last_full_pass_at` meta row at the end of every pass and keys refresh on
// (marker age > TTL) OR (any source newer than the marker); the fast path now
// also stamps its cursor.
// ---------------------------------------------------------------------------

function shortSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function diag(): Promise<Record<string, any>> {
  const mod = (await import('../src/lib/recall-store.js')) as unknown as Record<
    string,
    Record<string, any>
  >;
  return mod.__recallDiagnostics;
}

function mdOnlySources(dirPath: string, body: string): { sources: RecallSources; dbPath: string } {
  const tb = join(dirPath, 'topic-brains', '1_1'); // WP-6 C20: operator-grammar dir name
  mkdirSync(tb, { recursive: true });
  writeFileSync(join(tb, 'BRAIN.md'), body, 'utf8');
  return {
    sources: { ...emptySources(), topicBrains: { dir: join(dirPath, 'topic-brains') } },
    dbPath: join(dirPath, 'recall.sqlite'),
  };
}

describe('AI-341 refresh: last-full-pass marker (BUGWAVE WP8)', () => {
  it('two consecutive queries perform exactly one source pass; the second is zero re-index', async () => {
    const { sources, dbPath } = mdOnlySources(dir, '## Alpha Section\nalpha marker text\n');
    await indexRecall(dbPath, sources);
    // indexRecall stamps the marker itself (every full pass does), so strip it
    // to exercise the markerless arm a pre-upgrade store is in.
    const wdb = new Database(dbPath);
    try {
      wdb.prepare(`DELETE FROM meta WHERE k = 'last_full_pass_at'`).run();
    } finally {
      wdb.close();
    }
    const d = await diag();
    d.reset();

    const r1 = await queryRecall(dbPath, sources, { q: 'alpha' });
    assert.notEqual(r1.indexed, null, 'first query on a markerless store must run the pass');
    const r2 = await queryRecall(dbPath, sources, { q: 'alpha' });
    assert.equal(r2.indexed, null, 'second consecutive query must NOT re-run the source pass');
    assert.equal(d.sourcePassCount, 1, 'source-pass counter must be exactly 1 across the two queries');

    const rdb = new Database(dbPath, { readonly: true });
    try {
      const marker = rdb.prepare(`SELECT v FROM meta WHERE k = 'last_full_pass_at'`).get() as
        | { v: string }
        | undefined;
      assert.ok(marker && !Number.isNaN(Date.parse(marker.v)), 'meta last_full_pass_at row must exist after a pass');
    } finally {
      rdb.close();
    }
  });

  it('CAN-FAIL: a quiet md-only store older than the TTL no longer re-indexes on every query', async () => {
    const { sources, dbPath } = mdOnlySources(dir, '## Beta Section\nbeta marker text\n');
    await indexRecall(dbPath, sources);
    // Margin, not a behaviour knob. Query 1 must see the marker aged PAST the
    // TTL; query 2 must see the marker freshly stamped by query 1's own pass,
    // and the gap it has to survive is not the TTL but the real cost of
    // `runQuery` + the first query's `db.close()` + the second's `openStore` —
    // measured at ~350 ms on this box (better-sqlite3 WAL: open+work 112-540 ms,
    // close 108-195 ms). The old 80 ms sleep against a 30 ms TTL therefore
    // expired legitimately and the test failed on a PRE-EXISTING margin bug,
    // never on the code it guards (verified at HEAD 2026-10-28). Production TTL
    // is RECALL_REFRESH_MS = 600_000, so this margin exists only here.
    await shortSleep(2500);
    const TTL = 2000;

    const a = await queryRecall(dbPath, sources, { q: 'beta' }, TTL);
    assert.notEqual(a.indexed, null, 'store aged past the TTL: this query must refresh');
    const b = await queryRecall(dbPath, sources, { q: 'beta' }, TTL);
    assert.equal(
      b.indexed,
      null,
      'the back-to-back second query ran a FULL source pass although nothing changed ' +
        '(pre-fix: the unchanged fast path stamped nothing, so MIN(updated_at) stayed aged ' +
        'and every query after the TTL re-indexed — the ~105s class)'
    );
  });

  it('a source changed after the last pass is picked up by the next query even within the TTL', async () => {
    const convLive = join(dir, 'conversation-history.jsonl');
    writeFileSync(convLive, convTurn({ text: 'early freshness token' }), 'utf8');
    const sources: RecallSources = {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dir, 'archive') },
    };
    const dbPath = join(dir, 'recall.sqlite');
    await indexRecall(dbPath, sources);
    await shortSleep(20); // keep the append's mtime strictly after the marker stamp
    appendFileSync(convLive, convTurn({ text: 'late freshness token zqx' }), 'utf8');

    const r = await queryRecall(dbPath, sources, { q: 'zqx' });
    assert.equal(
      r.total,
      1,
      'an append newer than the last pass must trigger the refresh arm even inside the TTL window'
    );
  });

  it('an absent-but-configured source does not force a pass on every query', async () => {
    const { sources, dbPath } = mdOnlySources(dir, '## Gamma Section\ngamma marker text\n');
    const withGhost: RecallSources = {
      ...sources,
      conversation: { live: join(dir, 'no-such-history.jsonl'), archiveDir: join(dir, 'no-such-archive') },
    };
    await indexRecall(dbPath, withGhost);
    const d = await diag();
    d.reset();
    const r = await queryRecall(dbPath, withGhost, { q: 'gamma' });
    assert.equal(
      r.indexed,
      null,
      'ENOENT sources are "not newer" — a permanently absent source must not defeat the quiet-store fast path'
    );
    assert.equal(d.sourcePassCount, 0);
  });
});

describe('AI-366 unit-commit instrumentation (BUGWAVE WP8)', () => {
  it('unit commits are counted and timed; an over-budget commit is recorded', async () => {
    const d = await diag();
    d.reset();
    // Pre-create the store with a CPU-burning insert trigger (same technique
    // as the 2026-09-27 wall-time-budget test) so a SINGLE row costs more
    // than the budget — the per-row budget check always lets >=1 row through,
    // so the unit then exceeds its budget exactly the way a slow COMMIT
    // would, and the instrumentation must record it.
    const dbPath = join(dir, 'recall.sqlite');
    const rdb = new Database(dbPath);
    try {
      rdb.pragma('journal_mode = WAL');
      rdb.exec(`
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (
  doc_id    TEXT PRIMARY KEY,
  source    TEXT NOT NULL,
  ref_json  TEXT NOT NULL,
  ts        TEXT,
  thread_id INTEGER,
  role      TEXT,
  title     TEXT NOT NULL DEFAULT '',
  text      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS docs_source_ts ON docs(source, ts);
CREATE INDEX IF NOT EXISTS docs_thread_ts ON docs(thread_id, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(doc_id UNINDEXED, title, text);
CREATE TABLE IF NOT EXISTS cursors (
  source      TEXT PRIMARY KEY,
  cursor_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
INSERT OR REPLACE INTO meta (k, v) VALUES ('schema_version', '1');
CREATE TRIGGER IF NOT EXISTS slow_burn_on_insert AFTER INSERT ON docs BEGIN
  SELECT count(*) FROM (
    WITH RECURSIVE burn(x) AS (
      SELECT 1 UNION ALL SELECT x + 1 FROM burn WHERE x < 60000
    ) SELECT x FROM burn
  );
END;
      `);
    } finally {
      rdb.close();
    }

    const savedBudget = process.env.PA_RECALL_UNIT_BUDGET_MS;
    process.env.PA_RECALL_UNIT_BUDGET_MS = '1'; // any real row costs more than 1ms under the trigger
    try {
      const convLive = join(dir, 'conversation-history.jsonl');
      const lines: string[] = [];
      for (let i = 0; i < 5; i++) lines.push(convTurn({ text: `budget probe line ${i} zzqq${i}` }));
      writeFileSync(convLive, lines.join(''), 'utf8');
      const sources: RecallSources = {
        ...emptySources(),
        conversation: { live: convLive, archiveDir: join(dir, 'archive') },
      };
      await indexRecall(dbPath, sources);
    } finally {
      if (savedBudget === undefined) delete process.env.PA_RECALL_UNIT_BUDGET_MS;
      else process.env.PA_RECALL_UNIT_BUDGET_MS = savedBudget;
    }
    assert.ok(d.unitCommits >= 1, 'unit-commit counter must advance over a real pass');
    assert.ok(
      d.checkpointCommits >= 1,
      'the explicit post-unit PASSIVE checkpoint must run on a writing pass (AI-366 fix)'
    );
    assert.ok(d.overBudgetCommits.length >= 1, 'a unit over the (1ms) budget must be recorded');
    assert.ok(
      d.overBudgetCommits.every((e: { label: string; ms: number; budget: number }) => e.ms > e.budget),
      'every recorded over-budget entry must actually exceed its budget'
    );
  });
});

// ---------------------------------------------------------------------------
// BUGWAVE WP8 — AI-364: FTS re-key migration. docs_fts rowids drift away from
// docs rowids as updates delete+reinsert FTS rows, which keeps `deleteFts`
// (`DELETE FROM docs_fts WHERE doc_id = ?` over an UNINDEXED column) a full
// FTS scan forever. The one-time migration re-keys docs_fts so its rowid ==
// the owning docs row's rowid; the runtime then switches to rowid-keyed
// deletes, gated on a meta flag so the migration never double-runs and
// unmigrated stores keep today's statements byte-for-byte.
// ---------------------------------------------------------------------------

const REKEY_SCRIPT = join(__dirname, '..', '..', 'scripts', 'recall_fts_rekey.mjs');

function runRekeyScript(storePath: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [REKEY_SCRIPT, '--store', storePath, '--yes'], {
      cwd: dirname(REKEY_SCRIPT),
    });
    let out = '';
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (out += String(d)));
    child.on('error', (e) => (out += String(e)));
    child.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

function ftsIntrospect(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      docs: db.prepare('SELECT COUNT(*) AS c FROM docs').get() as { c: number },
      fts: db.prepare('SELECT COUNT(*) AS c FROM docs_fts').get() as { c: number },
      joined: db.prepare('SELECT COUNT(*) AS c FROM docs d JOIN docs_fts f ON f.doc_id = d.doc_id').get() as {
        c: number;
      },
      aligned: db
        .prepare('SELECT COUNT(*) AS c FROM docs d JOIN docs_fts f ON f.doc_id = d.doc_id AND f.rowid = d.rowid')
        .get() as { c: number },
      rekey: db.prepare(`SELECT v FROM meta WHERE k = 'fts_rowid_rekey'`).get() as { v: string } | undefined,
      misalignedBefore: db
        .prepare('SELECT COUNT(*) AS c FROM docs_fts f JOIN docs d ON d.doc_id = f.doc_id WHERE f.rowid != d.rowid')
        .get() as { c: number },
    };
  } finally {
    db.close();
  }
}

// Drift comes from a true doc_id UPDATE: upsert DO UPDATE keeps the docs
// rowid while the FTS row is deleted and reinserted at max+1. The real
// producer path for that is the JSONL rotation rule — the file shrinks below
// the stored byte offset, the cursor resets to 0, and the reused doc_ids
// (`conv:<file>:<offset>`) re-upsert with new content. A brain-file heading
// change would NOT do it: whole-file sources rebuild via a full prefix
// delete+reinsert, and rowids realign.
function driftFixtures(dirPath: string): { sources: RecallSources; dbPath: string; convLive: string } {
  const convLive = join(dirPath, 'conversation-history.jsonl');
  return {
    sources: {
      ...emptySources(),
      conversation: { live: convLive, archiveDir: join(dirPath, 'archive') },
    },
    dbPath: join(dirPath, 'recall.sqlite'),
    convLive,
  };
}

describe('AI-364 FTS re-key migration script (BUGWAVE WP8)', () => {
  it('rekeys a drifted store: VERDICT OK, backup written, full alignment, meta flag set', async () => {
    const { sources, dbPath, convLive } = driftFixtures(dir);
    writeFileSync(
      convLive,
      convTurn({ text: 'first turn long enough one' }) +
        convTurn({ text: 'second turn long enough two' }) +
        convTurn({ text: 'third turn long enough three' }),
      'utf8'
    );
    await indexRecall(dbPath, sources);
    // Rotation: the file shrinks below the stored offset; line 0's doc_id is
    // re-upserted with new content — the in-place update that drifts fts
    // rowids ahead of docs.
    writeFileSync(convLive, convTurn({ text: 'first turn REPLACED content' }), 'utf8');
    await indexRecall(dbPath, sources);

    const before = ftsIntrospect(dbPath);
    assert.ok(before.misalignedBefore.c >= 1, 'fixture must actually exhibit rowid drift before the migration');

    const res = await runRekeyScript(dbPath);
    assert.equal(res.code, 0, `script failed: ${res.out}`);
    assert.ok(res.out.includes('VERDICT: OK'), `missing VERDICT: OK in: ${res.out}`);

    const after = ftsIntrospect(dbPath);
    assert.equal(after.docs.c, before.docs.c, 'docs must be untouched by the re-key');
    assert.equal(after.fts.c, after.docs.c, 'fts row count must equal docs row count');
    assert.equal(after.joined.c, after.docs.c, 'every doc must be queryable exactly once');
    assert.equal(after.aligned.c, after.docs.c, 'every fts rowid must equal its docs rowid');
    assert.equal(after.rekey?.v, '1', 'meta fts_rowid_rekey must be set');

    const backups = readdirSync(dir).filter((f) => f.startsWith('recall.sqlite.bak-'));
    assert.ok(backups.length >= 1, `expected a backup file, got [${backups.join(', ')}]`);

    const again = await runRekeyScript(dbPath);
    assert.notEqual(again.code, 0, 'a second run must refuse (never double-runs)');
    assert.ok(/already/i.test(again.out), `refusal must say why: ${again.out}`);
  });

  it('post-migration, updates/deletes through the real store keep exactly one FTS row per doc', async () => {
    const { sources, dbPath, convLive } = driftFixtures(dir);
    writeFileSync(
      convLive,
      convTurn({ text: 'original alpha text' }) + convTurn({ text: 'original beta text' }),
      'utf8'
    );
    await indexRecall(dbPath, sources);
    const res = await runRekeyScript(dbPath);
    assert.equal(res.code, 0, `script failed: ${res.out}`);

    // Update path (rowid-keyed deleteFts + rowid-aligned insertFts): rotate
    // the file again — the reused doc_id re-upserts in place.
    writeFileSync(convLive, convTurn({ text: 'rotated gamma text' }), 'utf8');
    await indexRecall(dbPath, sources);
    const gone = await queryRecall(dbPath, sources, { q: 'alpha' });
    assert.equal(gone.total, 0, 'the replaced doc text must be deleted from the rekeyed FTS');
    const updated = await queryRecall(dbPath, sources, { q: 'gamma' });
    assert.equal(updated.total, 1, 'updated doc must appear exactly once (no stale FTS twin)');
    const invNow = ftsIntrospect(dbPath);
    assert.equal(invNow.aligned.c, invNow.docs.c, 'alignment must hold after a post-rekey update');

    // Append path: a brand-new doc lands aligned.
    appendFileSync(convLive, convTurn({ text: 'post rekey append uniqueqq' }), 'utf8');
    await indexRecall(dbPath, sources);
    const appended = await queryRecall(dbPath, sources, { q: 'uniqueqq' });
    assert.equal(appended.total, 1, 'a doc added after the re-key must be queryable exactly once');

    // Vanish path (whole-file source): deleting the file removes its docs
    // from the rekeyed FTS via the rowid-keyed bulk delete.
    const brainFile = join(dir, 'topic-brains', '2_2'); // WP-6 C20: operator-grammar dir name
    mkdirSync(brainFile, { recursive: true });
    const brainMd = join(brainFile, 'BRAIN.md');
    writeFileSync(brainMd, '## Vanish Section\nvanishtoken body\n', 'utf8');
    const withBrain: RecallSources = {
      ...sources,
      topicBrains: { dir: join(dir, 'topic-brains') },
    };
    await indexRecall(dbPath, withBrain);
    const beforeVanish = await queryRecall(dbPath, withBrain, { q: 'vanishtoken' });
    assert.equal(beforeVanish.total, 1, 'brain doc must index before the vanish arm');
    unlinkSync(brainMd);
    await indexRecall(dbPath, withBrain);
    const vanished = await queryRecall(dbPath, withBrain, { q: 'vanishtoken' });
    assert.equal(vanished.total, 0, 'vanished file docs must be removed from the rekeyed FTS');
    const inv = ftsIntrospect(dbPath);
    assert.equal(inv.fts.c, inv.docs.c, 'no orphan FTS rows may remain');
  });

  it('refuses to run against a store whose schema_version is foreign', async () => {
    const dbPath = join(dir, 'recall.sqlite');
    const rdb = new Database(dbPath);
    try {
      rdb.exec(`CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
      rdb.prepare(`INSERT INTO meta (k, v) VALUES ('schema_version', '99')`).run();
    } finally {
      rdb.close();
    }
    const res = await runRekeyScript(dbPath);
    assert.notEqual(res.code, 0, 'foreign schema_version must refuse');
    assert.ok(/schema/i.test(res.out), `refusal must name the schema gate: ${res.out}`);
  });

  it('refuses to run without --yes', async () => {
    const child = spawn(process.execPath, [REKEY_SCRIPT, '--store', join(dir, 'recall.sqlite')], {
      cwd: dirname(REKEY_SCRIPT),
    });
    let out = '';
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (out += String(d)));
    const code: number = await new Promise((resolve) => child.on('close', (c) => resolve(c ?? -1)));
    assert.notEqual(code, 0, 'missing --yes must refuse');
    assert.ok(/--yes/.test(out), `refusal must name --yes: ${out}`);
  });
});
