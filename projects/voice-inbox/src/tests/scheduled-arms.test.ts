/**
 * SA — the scheduled-arms FS reader (scheduled-visibility wave S2, 2026-11-04).
 *
 * readScheduledArms (src/scheduled-arms.ts) reads <paHome()>/reminders.json for
 * voice_inbox_resume arms. Two row families:
 *  - condition_resume arms: message "Condition-gated resume [<label>]: attempt
 *    n/m" + resume_action.prompt "Condition-gated resume [cr-<8hex>]: run
 *    python ... check --id cr-<8hex>" → label from the message bracket, crId
 *    from the bracketed id in the prompt, condition null (the ledger marker
 *    carries it), source 'condition-resume'.
 *  - bare two-step reminders (add_reminder --resume-action-json): label = the
 *    message (trim, 120 cap), condition = resume_action.prompt (160 cap),
 *    crId null, source 'reminder'.
 *
 * The crId is the dedup glue: ledger.ts drops FS rows whose crId appears in
 * any member's scheduled markers (armed or resolved), so a post-wave arm
 * renders exactly once — via its marker.
 *
 * Hermeticity: PA_HOME is pinned to a temp dir at module top (glance-endpoint
 * precedent — every file's suite runs in its own process); each test writes
 * its own reminders.json fixture and resets the module TTL cache.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readScheduledArms, __resetScheduledArmsForTests } from '../scheduled-arms.js';

const HOME = mkdtempSync(join(tmpdir(), 'voice-inbox-scheduled-arms-'));
process.env.PA_HOME = HOME;

const CONV_A = 'vi-aaaa1111bbbb';
const CONV_B = 'vi-cccc2222dddd';

function writeReminders(rows: unknown[]): void {
  writeFileSync(join(HOME, 'reminders.json'), JSON.stringify(rows, null, 2), 'utf8');
}

function writeRemindersRaw(text: string): void {
  writeFileSync(join(HOME, 'reminders.json'), text, 'utf8');
}

/** The condition_resume mint shape: label bracket in the message, cr id
 *  bracket in the resume prompt. */
function crRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    due_at: '2026-11-04T20:30:00+00:00',
    message: 'Condition-gated resume [Deploy check]: attempt 1/3',
    chat_id: '-1001234567890',
    thread_id: null,
    resume_action: {
      type: 'voice_inbox_resume',
      conversation_id: CONV_A,
      prompt:
        'Automatic follow-up [cr-a1b2c3d4]: Deploy check. It resumes on its own once its waiting condition is met. If you are the resumed worker, run: python "C:/example repo/projects/reminders/condition_resume.py" check --id cr-a1b2c3d4 and follow the printed instructions.',
    },
    ...over,
  };
}

/** The bare two-step recipe shape (add_reminder --resume-action-json). */
function bareRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    due_at: '2026-11-04T21:45:00+00:00',
    message: 'Check whether the disk copy finished',
    chat_id: '0',
    thread_id: null,
    resume_action: {
      type: 'voice_inbox_resume',
      conversation_id: CONV_A,
      prompt: 'Look at the disk-copy thread and confirm the files landed.',
    },
    ...over,
  };
}

before(() => {
  __resetScheduledArmsForTests();
});

after(() => {
  rmSync(HOME, { recursive: true, force: true });
});

beforeEach(() => {
  __resetScheduledArmsForTests();
});

describe('SA — readScheduledArms fixtures', () => {
  it('SA1: a condition-resume row parses — label from the message bracket, crId from the prompt', () => {
    writeReminders([crRow()]);
    const rows = readScheduledArms(CONV_A);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
      conversation_id: CONV_A,
      label: 'Deploy check',
      condition: null,
      nextCheckMs: Date.parse('2026-11-04T20:30:00+00:00'),
      crId: 'cr-a1b2c3d4',
      source: 'condition-resume',
    });
  });

  it('SA2: a bare reminder row — label is the message, condition is the prompt, no crId', () => {
    writeReminders([bareRow()]);
    const rows = readScheduledArms(CONV_A);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
      conversation_id: CONV_A,
      label: 'Check whether the disk copy finished',
      condition: 'Look at the disk-copy thread and confirm the files landed.',
      nextCheckMs: Date.parse('2026-11-04T21:45:00+00:00'),
      crId: null,
      source: 'reminder',
    });
  });

  it('SA3: clamps — bare label caps at 120 chars, bare condition at 160', () => {
    const longMessage = `  ${'m'.repeat(200)}  `;
    const longPrompt = `  ${'p'.repeat(300)}  `;
    writeReminders([bareRow({ message: longMessage, resume_action: { type: 'voice_inbox_resume', conversation_id: CONV_A, prompt: longPrompt } })]);
    const rows = readScheduledArms(CONV_A);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].label.length, 120);
    assert.equal(rows[0].label, 'm'.repeat(120));
    assert.equal(rows[0].condition?.length, 160);
    assert.equal(rows[0].condition, 'p'.repeat(160));
  });

  it('SA4: the dedup shape — a cr- row returns its crId so the ledger glue can drop it, a bare row returns null', () => {
    writeReminders([crRow(), bareRow({ due_at: '2026-11-04T22:00:00+00:00' })]);
    const rows = readScheduledArms(CONV_A);
    assert.equal(rows.length, 2);
    const bySource = new Map(rows.map((r) => [r.source, r]));
    assert.equal(bySource.get('condition-resume')?.crId, 'cr-a1b2c3d4');
    assert.equal(bySource.get('reminder')?.crId, null);
  });

  it('SA5: rows are grouped per conversation — a row for another conversation is not returned', () => {
    writeReminders([
      crRow(),
      bareRow({ resume_action: { type: 'voice_inbox_resume', conversation_id: CONV_B, prompt: 'for B' } }),
    ]);
    assert.equal(readScheduledArms(CONV_A).length, 1);
    assert.equal(readScheduledArms(CONV_B).length, 1);
    assert.equal(readScheduledArms('vi-eeee5555ffff').length, 0);
  });

  it('SA6: non-matching rows are skipped — no resume_action, wrong type, bad id, bad due_at', () => {
    writeReminders([
      { due_at: '2026-11-04T20:30:00+00:00', message: 'plain reminder', chat_id: '1' },
      {
        due_at: '2026-11-04T20:30:00+00:00',
        message: 'topic resume',
        resume_action: { type: 'topic_resume', prompt: 'x' },
      },
      {
        due_at: '2026-11-04T20:30:00+00:00',
        message: 'bad conversation id',
        resume_action: { type: 'voice_inbox_resume', conversation_id: 'not-a-vi-id', prompt: 'x' },
      },
      {
        message: 'missing due_at',
        resume_action: { type: 'voice_inbox_resume', conversation_id: CONV_A, prompt: 'x' },
      },
    ]);
    assert.deepEqual(readScheduledArms(CONV_A), []);
  });

  it('SA7: the id vocabulary guard — a non-vi- conversation id never opens the file', () => {
    writeReminders([crRow()]);
    assert.deepEqual(readScheduledArms('reminders.json'), []);
    assert.deepEqual(readScheduledArms('../../etc/passwd'), []);
    assert.deepEqual(readScheduledArms(''), []);
  });

  it('SA8: missing file → []; corrupt JSON → []; non-array JSON → [] (fail-open)', () => {
    const path = join(HOME, 'reminders.json');
    if (existsSync(path)) unlinkSync(path);
    __resetScheduledArmsForTests();
    assert.deepEqual(readScheduledArms(CONV_A), []);

    __resetScheduledArmsForTests();
    writeRemindersRaw('{not json');
    assert.deepEqual(readScheduledArms(CONV_A), []);

    __resetScheduledArmsForTests();
    writeRemindersRaw('{"a": 1}');
    assert.deepEqual(readScheduledArms(CONV_A), []);
  });

  it('SA9: the TTL cache returns the same object until __resetScheduledArmsForTests', () => {
    writeReminders([crRow()]);
    const first = readScheduledArms(CONV_A);
    // Overwrite the file — within the TTL the reader must serve the cached map.
    writeReminders([bareRow({ message: 'different row entirely' })]);
    const second = readScheduledArms(CONV_A);
    assert.equal(second, first, 'the TTL cache serves the same array');
    assert.equal(second[0].label, 'Deploy check', 'stale content is served within the TTL');

    __resetScheduledArmsForTests();
    const third = readScheduledArms(CONV_A);
    assert.notEqual(third, first);
    assert.equal(third.length, 1);
    assert.equal(third[0].label, 'different row entirely', 'after reset the new file content is read');
  });

  it('SA10: an unparseable due_at keeps the row with nextCheckMs 0 — fail-LOUD to overdue/Delayed, never silently invisible', () => {
    writeReminders([bareRow({ due_at: 'not-a-date' })]);
    const rows = readScheduledArms(CONV_A);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].nextCheckMs, 0);
  });
});
