/**
 * WP-12 (account-isolation W2) — shared-source scanning + the operator
 * approvals store (SPEC §3.10).
 *
 * Fakes: no ledger, no card transport. The only real IO is temp dirs (a temp
 * KB folder and a temp PA_HOME via helpers) — the live ~/.pa and the real KB
 * are never touched.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import {
  COMMON_MARKER,
  sectionHash,
  scanSharedSources,
  readApprovals,
  recordDecisions,
  effectiveDecision,
} from '../src/lib/knowledge-approvals.js';
import { approvalsStorePath } from '../src/lib/knowledge-spaces.js';
import { createTempPaHome, cleanup } from './helpers.js';
import type { notifyUser } from '../src/lib/notify.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let kbDir: string;
let ph: string;

beforeEach(async () => {
  kbDir = await mkdtemp(join(tmpdir(), 'wp12-kb-'));
  ph = await createTempPaHome();
  // The store tests write approvals.json directly — spaces/ must exist.
  mkdirSync(dirname(approvalsStorePath()), { recursive: true });
});

afterEach(async () => {
  await rm(kbDir, { recursive: true, force: true });
  await cleanup(ph);
});

async function writeKbFile(name: string, content: string): Promise<void> {
  await writeFile(join(kbDir, name), content, 'utf8');
}

/** A minimal two-section shared source: preamble + two `## ` sections. */
const TWO_SECTION_FILE = [
  '# Common — Family',
  '',
  'Preamble text that is never published.',
  '',
  '<!-- pa-common: audience=everyone -->',
  '',
  '## Asha',
  '',
  'Asha’s school play is Friday.',
  '',
  '## Vikram',
  '',
  'Vikram lost a tooth.',
  '',
].join('\n');

type NotifyFn = typeof notifyUser;
type NotifyCall = { subject: string; body: string; opts?: Parameters<NotifyFn>[2] };

function notifyRecorder(): { calls: NotifyCall[]; fn: NotifyFn } {
  const calls: NotifyCall[] = [];
  const fn = (async (subject: string, body: string, opts?: Parameters<NotifyFn>[2]) => {
    calls.push({ subject, body, opts });
    return { sent: true, suppressed: false };
  }) as NotifyFn;
  return { calls, fn };
}

// ---------------------------------------------------------------------------
// sectionHash — the §3.10 normalization contract
// ---------------------------------------------------------------------------

describe('sectionHash', () => {
  const base = '## Asha\n\nAsha’s school play is Friday.\n';

  it('H1: CRLF, per-line trailing whitespace and trailing blank lines normalize to the same hash', () => {
    const crlf = '## Asha\r\n\r\nAsha’s school play is Friday.\r\n';
    const padded = '## Asha   \n\nAsha’s school play is Friday.  \n\n\n';
    const trailingBlanks = '## Asha\n\nAsha’s school play is Friday.\n\n\n\n';
    assert.equal(sectionHash(crlf), sectionHash(base), 'CRLF → LF is invisible');
    assert.equal(sectionHash(padded), sectionHash(base), 'trailing per-line whitespace is invisible');
    assert.equal(sectionHash(trailingBlanks), sectionHash(base), 'trailing blank lines are invisible');
    assert.match(sectionHash(base), /^[0-9a-f]{64}$/, 'sha256 hex');
  });

  it('H2: any text change — even whitespace inside the section — changes the hash', () => {
    assert.notEqual(sectionHash('## Asha\n\nAsha’s school play is Monday.\n'), sectionHash(base));
    assert.notEqual(sectionHash('## Asha\n\nAsha’s school play is Friday.\n\nOne more line.\n'), sectionHash(base));
    assert.notEqual(sectionHash('## Vikram\n\nAsha’s school play is Friday.\n'), sectionHash(base), 'the heading line is part of the section');
  });
});

// ---------------------------------------------------------------------------
// scanSharedSources — marker decides, not the name; preamble never published
// ---------------------------------------------------------------------------

describe('scanSharedSources', () => {
  it('S1: extracts sections from marked files with file, heading, exact text and the section hash', async () => {
    await writeKbFile('Common - Family.md', TWO_SECTION_FILE);
    const sections = scanSharedSources(kbDir);
    assert.deepEqual(sections.map((s) => s.heading), ['Asha', 'Vikram']);
    assert.equal(sections[0].file, 'Common - Family.md');
    // `text` is the NORMALIZED section (the same form sectionHash hashes and
    // the publisher writes): no trailing newline, no per-line trailing blanks.
    assert.equal(sections[0].text, '## Asha\n\nAsha’s school play is Friday.');
    assert.equal(sections[0].sha256, sectionHash('## Asha\n\nAsha’s school play is Friday.\n'));
  });

  it('S2: a file without the marker is operator-only — ignored even when named Common - X.md', async () => {
    await writeKbFile('Common - Family.md', TWO_SECTION_FILE.replace(COMMON_MARKER + '\n', ''));
    await writeKbFile('Common - Unmarked.md', '# Common — Unmarked\n\n## Secret\n\nDo not share.\n');
    assert.deepEqual(scanSharedSources(kbDir), [], 'the marker decides, not the name');
  });

  it('S3: the marker must be within the FIRST 5 lines — line 6 is too late', async () => {
    const late = ['# Common — Family', '', '', '', '', COMMON_MARKER, '', '## Asha', '', 'text'].join('\n');
    await writeKbFile('Common - Late.md', late);
    assert.deepEqual(scanSharedSources(kbDir), []);
  });

  it('S4: the exact marker line is required — a near-miss variant does not mark', async () => {
    await writeKbFile('Common - Near.md', `# Common — Near\n\n<!-- pa-common: audience=everyone -->extra\n\n## Asha\n\ntext\n`);
    assert.deepEqual(scanSharedSources(kbDir), []);
  });

  it('S5: preamble text before the first `## ` heading is never a section', async () => {
    await writeKbFile('Common - Family.md', TWO_SECTION_FILE);
    const sections = scanSharedSources(kbDir);
    const all = sections.map((s) => s.text).join('\n');
    assert.equal(all.includes('Preamble text'), false, 'pre-first-heading text is not published');
    assert.equal(all.includes('never published'), false);
    const h1 = readFileSync(join(kbDir, 'Common - Family.md'), 'utf8').split('\n')[0];
    assert.equal(all.includes(h1), false, 'the `# ` title line is preamble, not a section');
  });

  it('S6: only top-level *.md files are scanned — nested dirs and non-md are invisible', async () => {
    await writeKbFile('Common - Family.md', TWO_SECTION_FILE);
    await mkdir(join(kbDir, 'nested'), { recursive: true });
    await writeFile(join(kbDir, 'nested', 'Common - Nested.md'), `# Common — Nested\n\n${COMMON_MARKER}\n\n## Deep\n\ndeep text\n`);
    await writeFile(join(kbDir, 'notes.txt'), `${COMMON_MARKER}\n\n## Txt\n\ntext\n`);
    const sections = scanSharedSources(kbDir);
    assert.deepEqual(sections.map((s) => s.heading), ['Asha', 'Vikram'], 'only the top-level md file');
  });

  it('S7: results come in KB file-name order, then section order', async () => {
    await writeKbFile('Common - Zebra.md', `# Common — Zebra\n\n${COMMON_MARKER}\n\n## Zed\n\nz\n`);
    await writeKbFile('Common - Apple.md', `# Common — Apple\n\n${COMMON_MARKER}\n\n## Ann\n\na\n\n## Bee\n\nb\n`);
    const sections = scanSharedSources(kbDir);
    assert.deepEqual(
      sections.map((s) => `${s.file}/${s.heading}`),
      ['Common - Apple.md/Ann', 'Common - Apple.md/Bee', 'Common - Zebra.md/Zed'],
    );
  });

  it('S8: an unreadable KB file is skipped — never throws', async () => {
    await writeKbFile('Common - Family.md', TWO_SECTION_FILE);
    await mkdir(join(kbDir, 'Common - Locked.md'), { recursive: true }); // a DIR named *.md — read fails
    const sections = scanSharedSources(kbDir);
    assert.deepEqual(sections.map((s) => s.heading), ['Asha', 'Vikram']);
  });
});

// ---------------------------------------------------------------------------
// readApprovals / recordDecisions — the approvals store with quarantine
// ---------------------------------------------------------------------------

describe('readApprovals + recordDecisions', () => {
  it('A1: a missing store reads empty, never corrupt', async () => {
    const { calls, fn } = notifyRecorder();
    const res = await readApprovals({ notifyFn: fn });
    assert.equal(res.corrupt, null);
    assert.deepEqual(res.store, { version: 1, decisions: [] });
    assert.equal(existsSync(approvalsStorePath()), false);
    assert.equal(calls.length, 0);
  });

  it('A2: a well-formed store round-trips through recordDecisions', async () => {
    await recordDecisions([
      { file: 'Common - Family.md', heading: 'Asha', sha256: 'a'.repeat(64), decision: 'share', requestId: 'ir-1' },
    ]);
    const res = await readApprovals();
    assert.equal(res.corrupt, null);
    assert.equal(res.store.decisions.length, 1);
    const d = res.store.decisions[0];
    assert.equal(d.file, 'Common - Family.md');
    assert.equal(d.heading, 'Asha');
    assert.equal(d.sha256, 'a'.repeat(64));
    assert.equal(d.decision, 'share');
    assert.equal(d.requestId, 'ir-1');
    assert.match(d.ref, /^s-[0-9a-f]{12}$/, 'ref is s-<12 hex>');
    assert.equal(Number.isNaN(Date.parse(d.decidedAt)), false, 'decidedAt is ISO');
    // Decisions are written ONLY by recordDecisions — the schema is the pinned one.
    assert.deepEqual(Object.keys(d).sort(), ['decidedAt', 'decision', 'file', 'heading', 'ref', 'requestId', 'sha256']);
  });

  it('A3: a corrupt store (parse failure) is quarantined with the pinned name shape, alerts ONCE, keeps the original bytes', async () => {
    const original = '{ this is not json';
    writeFileSync(approvalsStorePath(), original, 'utf8');
    const { calls, fn } = notifyRecorder();
    const res = await readApprovals({ notifyFn: fn });
    assert.ok(res.corrupt, 'the corrupt flag is set');
    assert.deepEqual(res.store.decisions, [], 'an empty store is returned, never a partial read');
    const renamedTo = res.corrupt.renamedTo;
    assert.match(renamedTo, /approvals\.json\.corrupt-\d{14}$/, 'pinned quarantine name shape');
    assert.equal(existsSync(renamedTo), true);
    assert.equal(readFileSync(renamedTo, 'utf8'), original, 'the original bytes are preserved');
    assert.equal(existsSync(approvalsStorePath()), false, 'the corrupt file moved away — never overwritten in place');
    assert.equal(calls.length, 1, 'notifyUser fires exactly once');
    assert.equal(calls[0].subject, 'Shared notes: approvals store set aside');
    assert.equal(calls[0].body, renamedTo);
    assert.equal(calls[0].opts?.dedupKey, 'knowledge-approvals-corrupt');
    assert.equal(calls[0].opts?.severity, 'error');
  });

  it('A4: wrong shape is corrupt too — version !== 1, non-array decisions, bad entry fields', async () => {
    const bads = [
      '{"version": 2, "decisions": []}',
      '{"version": 1, "decisions": "nope"}',
      '{"version": 1, "decisions": [{"file": "f.md"}]}',
      '{"version": 1, "decisions": [{"file": 3, "heading": "h", "sha256": "' + 'a'.repeat(64) + '", "decision": "share", "decidedAt": "x", "requestId": null, "ref": "s-000000000000"}]}',
      '{"version": 1, "decisions": [{"file": "f.md", "heading": "h", "sha256": "zz", "decision": "maybe", "decidedAt": "x", "requestId": null, "ref": "s-000000000000"}]}',
    ];
    for (const bad of bads) {
      writeFileSync(approvalsStorePath(), bad, 'utf8');
      const { calls, fn } = notifyRecorder();
      const res = await readApprovals({ notifyFn: fn });
      assert.deepEqual(res.store.decisions, [], `quarantined: ${bad}`);
      assert.ok(res.corrupt, `corrupt flag set: ${bad}`);
      assert.equal(calls.length, 1);
      assert.equal(existsSync(approvalsStorePath()), false);
    }
  });

  it('A5: after quarantine a fresh store can be written — the corrupt file is never overwritten', async () => {
    const original = 'garbage';
    writeFileSync(approvalsStorePath(), original, 'utf8');
    const res1 = await readApprovals();
    const renamedTo = (res1.corrupt as { renamedTo: string }).renamedTo;
    await recordDecisions([
      { file: 'Common - Family.md', heading: 'Vikram', sha256: 'b'.repeat(64), decision: 'keep-private' },
    ]);
    const res2 = await readApprovals();
    assert.equal(res2.corrupt, null, 'the fresh store is valid');
    assert.equal(res2.store.decisions.length, 1);
    assert.equal(readFileSync(renamedTo, 'utf8'), original, 'the quarantine copy still holds the corrupt bytes');
  });

  it('A6: effectiveDecision is last-wins per (file, heading, sha256); a changed hash has no decision', async () => {
    const key = { file: 'Common - Family.md', heading: 'Asha', sha256: 'a'.repeat(64) };
    await recordDecisions([{ ...key, decision: 'share' }]);
    await recordDecisions([{ ...key, decision: 'keep-private' }]);
    const res = await readApprovals();
    assert.equal(res.store.decisions.length, 2, 'append-only: both decisions survive');
    assert.equal(effectiveDecision(res.store, key.file, key.heading, key.sha256), 'keep-private', 'the later decision supersedes');
    assert.equal(effectiveDecision(res.store, key.file, key.heading, 'c'.repeat(64)), null, 'any text change asks again');
    assert.equal(effectiveDecision(res.store, 'Common - Other.md', key.heading, key.sha256), null);
  });
});
