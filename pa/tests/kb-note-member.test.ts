// kb-note-member (account-isolation wave W3, WP-4): a member's kb_note lands
// in HER OWN space (`<PA_HOME>/spaces/members/<tenantId>/Sources.md`) with the
// same section shape applyKbNote produces — never the operator's Ecosystem KB
// path. The operator appendKbNote path must stay byte-identical across the
// appendKbNoteTo refactor: the golden below was captured from the PRE-refactor
// function during this file's red-first run (2026-11-26, offset 330 pinned), so the green run
// after the refactor is the byte-identity proof itself.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'fs';
import { readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { appendKbNote, appendMemberKbNote } from '../src/lib/kb-note.js';

let dir: string;
let prevKbPath: string | undefined;
let prevTz: string | undefined;

const DOMAIN = 'Health';
const NOTE = 'Prefers the morning slot';
// The section text embeds the wall-clock date and local time, so the byte
// pins below are only deterministic under a frozen clock (t.mock.timers) AND
// a pinned offset (330, set in beforeEach — the golden tests the OVERRIDE
// path, not the default).
const FIXED_MS = Date.parse('2026-11-26T04:10:00.000Z'); // = 2026-11-26 09:40 local (+05:30)

// GOLDEN captured from the PRE-refactor appendKbNote (skeleton `wx` create +
// applyKbNote section append) at FIXED_MS, PA_TZ_OFFSET_MINUTES=330 pinned.
const GOLDEN = [
  '# Sources',
  '',
  'Cross-topic system-of-record index.',
  '',
  '---',
  '',
  '## Health',
  '',
  '<!-- LIVING SECTION -->',
  '',
  '*Last updated: 2026-11-26*',
  '',
  '- **Recent**: Prefers the morning slot (auto, 2026-11-26 09:40 +05:30)',
  '',
  '---',
  '',
].join('\n');

beforeEach(() => {
  prevKbPath = process.env.PA_KB_SOURCES_PATH;
  prevTz = process.env.PA_TZ_OFFSET_MINUTES;
  delete process.env.PA_KB_SOURCES_PATH;
  process.env.PA_TZ_OFFSET_MINUTES = '330'; // pin the offset the golden assumes (override path)
  dir = mkdtempSync(join(tmpdir(), 'kb-member-'));
  process.env.PA_HOME = dir;
});

afterEach(async () => {
  if (prevKbPath === undefined) delete process.env.PA_KB_SOURCES_PATH;
  else process.env.PA_KB_SOURCES_PATH = prevKbPath;
  if (prevTz === undefined) delete process.env.PA_TZ_OFFSET_MINUTES;
  else process.env.PA_TZ_OFFSET_MINUTES = prevTz;
  await rm(dir, { recursive: true, force: true });
});

describe('appendMemberKbNote (WP-4: the member kb_note write path)', () => {
  it('lands the note in spaces/members/<tenantId>/Sources.md with the applyKbNote section shape', async (t) => {
    assert.equal(typeof appendMemberKbNote, 'function', 'appendMemberKbNote must be exported from kb-note.js');
    t.mock.timers.enable({ apis: ['Date'], now: FIXED_MS });
    const ok = await appendMemberKbNote('t-1700000000001', DOMAIN, NOTE);
    assert.equal(ok, true, 'the member note write must succeed');
    const memberFile = join(dir, 'spaces', 'members', 't-1700000000001', 'Sources.md');
    const content = await readFile(memberFile, 'utf8');
    assert.equal(content, GOLDEN, 'the member Sources.md must match the applyKbNote section shape byte-for-byte');
    // Out-of-bounds proof: a member note never creates the common space, and
    // (PA_KB_SOURCES_PATH unset here) never the operator KB path.
    assert.equal(existsSync(join(dir, 'spaces', 'common')), false, 'the member write must not touch the common space');
  });

  it('a malformed tenant id returns false and writes nothing', async () => {
    const ok = await appendMemberKbNote('t-1a', DOMAIN, NOTE);
    assert.equal(ok, false, 'a malformed tenant id must be a clean false');
    assert.equal(
      existsSync(join(dir, 'spaces', 'members')),
      false,
      'no member dir may be created for a malformed tenant id',
    );
  });

  it('appendKbNote with PA_KB_SOURCES_PATH unset returns false (feature off — byte pin)', async () => {
    const ok = await appendKbNote(DOMAIN, NOTE);
    assert.equal(ok, false);
  });

  it('appendKbNote output stays byte-equal to the pre-refactor golden (operator byte-identity)', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: FIXED_MS });
    process.env.PA_KB_SOURCES_PATH = join(dir, 'operator-kb', 'Sources.md');
    const ok = await appendKbNote(DOMAIN, NOTE);
    assert.equal(ok, true);
    const content = await readFile(process.env.PA_KB_SOURCES_PATH as string, 'utf8');
    assert.equal(content, GOLDEN, 'the refactor must keep the operator kb_note bytes identical');
  });
});
