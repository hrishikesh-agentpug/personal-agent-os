import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  runReminderResumeDrain,
  reminderResumeDrainJob,
  validateVoiceInboxResumeAction,
  TRIGGER_SUMMARY_MAX_CHARS,
  type PendingReminderResumeRecord,
  type ReminderResumeDrainDeps,
} from '../src/lib/maintenance/jobs/reminder-resume-drain.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';

let dir: string;
let queuePath: string;

function ctx(now = Date.now()): MaintenanceJobContext {
  return { now, everyMs: 60_000 };
}

// (The FULL/CONTROL_ONLY/EXIT mode fixtures and the loadConfigFn seam
// died with the bot-mode gate at WP-12 — the drain runs on every pass.)

interface SpawnCall {
  file: string;
  args: readonly string[];
}

function depsWith(
  spawnLog: SpawnCall[],
  scriptStdout: (call: SpawnCall) => string | Promise<string> = () => '{"ok": true, "task_id": "vi-000000000001"}',
  extra: Partial<ReminderResumeDrainDeps> = {}
): ReminderResumeDrainDeps {
  return {
    queuePath,
    scriptPath: 'create_conversation_task.py',
    runnerFn: (async (file: string, args: readonly string[]) => {
      const call = { file, args };
      spawnLog.push(call);
      return { stdout: await scriptStdout(call) };
    }) as any,
    ...extra,
  };
}

async function writeQueue(records: PendingReminderResumeRecord[]): Promise<void> {
  await writeFile(queuePath, JSON.stringify(records, null, 2), 'utf8');
}

async function readQueue(): Promise<PendingReminderResumeRecord[]> {
  return JSON.parse(await readFile(queuePath, 'utf8'));
}

function voiceRecord(id: string, conversationId = 'vi-aaaaaaaaaaaa', prompt = 'run the check'): PendingReminderResumeRecord {
  return { id, queued_at: '2026-10-18T10:00:00Z', chat_id: 0, thread_id: 0, resume_action: { type: 'voice_inbox_resume', conversation_id: conversationId, prompt } };
}

function topicRecord(id: string): PendingReminderResumeRecord {
  return { id, queued_at: '2026-10-18T10:00:00Z', chat_id: 12345, thread_id: 7, resume_action: { type: 'topic_resume', prompt: 'check the thing' } };
}

beforeEach(async () => {
  dir = await createTempPaHome();
  queuePath = join(dir, 'pending-reminder-resume.json');
  await mkdir(dirname(queuePath), { recursive: true });
});

afterEach(async () => {
  await cleanup(dir);
});

describe('reminder-resume-drain job metadata', () => {
  it('is a pa-host delivery-class job: never shed, runs when not idle, one-minute cadence', () => {
    assert.equal(reminderResumeDrainJob.host, 'pa');
    assert.equal(reminderResumeDrainJob.destructive, false);
    assert.equal(reminderResumeDrainJob.shedWhenDegraded, false);
    assert.equal(reminderResumeDrainJob.runWhen, 'always');
    assert.equal(reminderResumeDrainJob.everyMs, 60_000);
    assert.match(reminderResumeDrainJob.name, /^[a-z0-9][a-z0-9-]*$/);
  });
});

describe('reminder-resume-drain consumption', () => {
  it('R3: control-only mode consumes ONLY the voice_inbox_resume leg and keeps topic_resume queued', async () => {
    await writeQueue([topicRecord('t1'), voiceRecord('r1'), topicRecord('t2')]);
    const spawnLog: SpawnCall[] = [];
    const result = await runReminderResumeDrain(ctx(), depsWith(spawnLog));
    assert.equal(result.touched, 1);
    assert.equal(spawnLog.length, 1);
    assert.ok(spawnLog[0].args.includes('--conversation-id'));
    assert.ok(spawnLog[0].args.includes('vi-aaaaaaaaaaaa'));
    assert.ok(spawnLog[0].args.includes('--text'));
    const rest = await readQueue();
    assert.equal(rest.length, 2);
    assert.ok(rest.every((r) => r.resume_action?.type === 'topic_resume'));
  });

  it('R4: exit mode (bot not running at all) consumes the voice leg the same way', async () => {
    await writeQueue([voiceRecord('r1')]);
    const spawnLog: SpawnCall[] = [];
    const result = await runReminderResumeDrain(ctx(), depsWith(spawnLog));
    assert.equal(result.touched, 1);
    assert.equal(spawnLog.length, 1);
    assert.deepEqual(await readQueue(), []);
  });

  it('R5: an invalid voice record is dropped (not retried forever) while valid siblings and topic records survive', async () => {
    const bad = voiceRecord('bad', 'not-a-vi-id');
    await writeQueue([bad, voiceRecord('good'), topicRecord('t1')]);
    const spawnLog: SpawnCall[] = [];
    const result = await runReminderResumeDrain(ctx(), depsWith(spawnLog));
    assert.equal(result.touched, 1);
    assert.equal(spawnLog.length, 1);
    assert.deepEqual((result.detail as any)?.dropped?.bad, 'voice_inbox_resume.conversation_id must match "vi-<12 hex>"');
    const rest = await readQueue();
    assert.equal(rest.length, 1);
    assert.equal(rest[0].id, 't1');
  });

  it('R6: a spawn failure loses the record (at-most-once, bot-drain parity) and is visible in detail, never thrown', async () => {
    await writeQueue([voiceRecord('r1')]);
    const spawnLog: SpawnCall[] = [];
    const result = await runReminderResumeDrain(
      ctx(),
      depsWith(spawnLog, () => {
        throw new Error('ENOENT');
      })
    );
    assert.equal(result.touched, 0);
    assert.deepEqual((result.detail as any)?.dropped?.r1, 'injection-failed');
    assert.deepEqual(await readQueue(), []);
  });

  it('R7: an ok:false script verdict (parseable JSON, failing exit) consumes the record with no success', async () => {
    await writeQueue([voiceRecord('r1')]);
    const spawnLog: SpawnCall[] = [];
    const result = await runReminderResumeDrain(
      ctx(),
      depsWith(spawnLog, () => '{"ok": false, "error": "conversation not found"}')
    );
    assert.equal(result.touched, 0);
    assert.deepEqual((result.detail as any)?.dropped?.r1, 'injection-failed');
  });

  it('R8: absent or non-array queue files are silent no-ops in a non-full mode', async () => {
    const spawnLog: SpawnCall[] = [];
    const absent = await runReminderResumeDrain(ctx(), depsWith(spawnLog));
    assert.equal(absent.touched, 0);
    await writeFile(queuePath, '{"not": "an array"}', 'utf8');
    const nonArray = await runReminderResumeDrain(ctx(), depsWith(spawnLog));
    assert.equal(nonArray.touched, 0);
    assert.equal(spawnLog.length, 0);
  });
});

describe('validateVoiceInboxResumeAction (mirror of the bot-side validator)', () => {
  const base = { type: 'voice_inbox_resume', conversation_id: 'vi-aaaaaaaaaaaa', prompt: 'do the thing' };

  it('accepts a well-formed action and trims the prompt', () => {
    const check = validateVoiceInboxResumeAction({ ...base, prompt: '  do the thing  ' });
    assert.ok(check.ok);
    if (check.ok) assert.equal(check.prompt, 'do the thing');
  });

  it('rejects: wrong type, extra keys, bad conversation id, empty/multiline/oversize/slash prompts', () => {
    assert.equal(validateVoiceInboxResumeAction({ ...base, type: 'topic_resume' }).ok, false);
    assert.equal(validateVoiceInboxResumeAction({ ...base, extra: 1 } as any).ok, false);
    assert.equal(validateVoiceInboxResumeAction({ ...base, conversation_id: 'vi-XYZ' }).ok, false);
    assert.equal(validateVoiceInboxResumeAction({ ...base, prompt: '   ' }).ok, false);
    assert.equal(validateVoiceInboxResumeAction({ ...base, prompt: 'two\nlines' }).ok, false);
    assert.equal(validateVoiceInboxResumeAction({ ...base, prompt: 'x'.repeat(501) }).ok, false);
    assert.equal(validateVoiceInboxResumeAction({ ...base, prompt: '/run something' }).ok, false);
    assert.equal(validateVoiceInboxResumeAction(undefined).ok, false);
  });

  // WP-L readable triggers (2026-11-06): the optional trigger_summary key
  // validates identically to the prompt; error strings are byte-identical
  // with add_reminder.py and telegram-bot/src/oauth.ts.
  it('WP-L: accepts a well-formed trigger_summary and trims it', () => {
    const check = validateVoiceInboxResumeAction({ ...base, trigger_summary: '  Automatic follow-up - scroll fix  ' });
    assert.ok(check.ok);
    if (check.ok) {
      assert.equal(check.triggerSummary, 'Automatic follow-up - scroll fix');
      assert.equal(check.prompt, 'do the thing');
    }
  });

  it('WP-L: rejects malformed trigger_summary with the pinned byte strings', () => {
    assert.equal(validateVoiceInboxResumeAction({ ...base, trigger_summary: 5 } as any).ok, false);
    assert.equal(
      (validateVoiceInboxResumeAction({ ...base, trigger_summary: 5 } as any) as any).error,
      'voice_inbox_resume.trigger_summary must be a string'
    );
    assert.equal(
      (validateVoiceInboxResumeAction({ ...base, trigger_summary: '   ' } as any) as any).error,
      'voice_inbox_resume.trigger_summary must not be empty'
    );
    assert.equal(
      (validateVoiceInboxResumeAction({ ...base, trigger_summary: 'two\nlines' } as any) as any).error,
      'voice_inbox_resume.trigger_summary must be a single line'
    );
    assert.equal(
      (validateVoiceInboxResumeAction({ ...base, trigger_summary: 'x'.repeat(301) } as any) as any).error,
      `voice_inbox_resume.trigger_summary exceeds ${TRIGGER_SUMMARY_MAX_CHARS} characters`
    );
    assert.equal(
      (validateVoiceInboxResumeAction({ ...base, trigger_summary: '/run x' } as any) as any).error,
      'voice_inbox_resume.trigger_summary must not start with "/"'
    );
    assert.equal(
      (validateVoiceInboxResumeAction({ ...base, extra: 1 } as any) as any).error,
      'voice_inbox_resume must have exactly the keys "type", "conversation_id" and "prompt" (plus optional "trigger_summary")'
    );
  });

  it('WP-L: the drain passes the record trigger_summary through as --trigger-summary', async () => {
    const record = voiceRecord('r1');
    (record.resume_action as Record<string, unknown>)['trigger_summary'] = 'Automatic follow-up - scroll fix';
    await writeQueue([record]);
    const spawnLog: SpawnCall[] = [];
    const result = await runReminderResumeDrain(ctx(), depsWith(spawnLog));
    assert.equal(result.touched, 1);
    assert.equal(spawnLog.length, 1);
    const i = spawnLog[0].args.indexOf('--trigger-summary');
    assert.notEqual(i, -1, 'the writer spawn carries --trigger-summary');
    assert.equal(spawnLog[0].args[i + 1], 'Automatic follow-up - scroll fix');
  });

  it('WP-L: a record WITHOUT a trigger_summary spawns the unchanged argv (no flag)', async () => {
    await writeQueue([voiceRecord('r1')]);
    const spawnLog: SpawnCall[] = [];
    await runReminderResumeDrain(ctx(), depsWith(spawnLog));
    assert.equal(spawnLog.length, 1);
    assert.equal(spawnLog[0].args.includes('--trigger-summary'), false, 'no flag when the record carries none');
  });
});
