import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import { appendTopicEvent, readTopicEvents } from '../src/lib/topic-events.js';
import { appendTask, listTasks, listNotes, _resetTopicTasksForTest } from '../src/lib/topic-tasks.js';
import { topicTaskCommand, topicNoteCommand, topicEventsCommand } from '../src/commands/topic.js';
import type { DeliveryResult, DeliverOpts } from '../src/lib/operator-output.js';
import type { FollowUpDeps } from '../src/lib/operator-follow-up.js';

/** Capture console.log/console.error while a command function runs. */
function captureConsole(): { out: string[]; err: string[]; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  return { out, err, restore: () => { console.log = origLog; console.error = origError; } };
}

interface Spy {
  delivered: DeliverOpts[];
  resumed: unknown[][];
  result: Partial<DeliveryResult>;
}
function makeSpy(result: Partial<DeliveryResult>): Spy {
  return { delivered: [], resumed: [], result };
}
function deps(spy: Spy): FollowUpDeps {
  return {
    deliverFn: async (input) => {
      spy.delivered.push(input);
      return { channel: 'pwa', requestedChannel: 'pwa', key: input.destination?.conversation, delivered: false, reason: 'sent', ...spy.result } as DeliveryResult;
    },
    resumeFn: async (...a) => {
      spy.resumed.push(a);
      return true;
    },
  };
}

describe('topic CLI', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
    _resetTopicTasksForTest();
    delete process.env.PA_TASK_ID;
  });

  afterEach(async () => {
    _resetTopicTasksForTest();
    await cleanup(dir);
    delete process.env.PA_TASK_ID;
  });

  describe('pa topic-task', () => {
    it('topic-task add starts a follow-up and writes nothing to the store', async () => {
      const spy = makeSpy({ delivered: true, reason: 'sent', taskId: 'vi-aaaaaaaaaaaa' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'Wave 1 dogfood', '--prompt', 'Report one line: done.'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.deepEqual(cap.out, ['Started follow-up vi-aaaaaaaaaaaa in 123_310']);
      assert.deepEqual(await listTasks(123, 310), []);
      assert.deepEqual(spy.resumed, [['vi-aaaaaaaaaaaa', 'Report one line: done.', undefined, 'Wave 1 dogfood']]);
    });

    it('topic-task add reports a deduped follow-up', async () => {
      const spy = makeSpy({ delivered: false, reason: 'card-dedup-suppressed' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'P'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.deepEqual(cap.out, ['Already delivered (deduped)']);
      assert.equal(spy.resumed.length, 0);
    });

    it('topic-task add exits 3 when the card is not delivered', async () => {
      const spy = makeSpy({ delivered: false, reason: 'disabled' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'P'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 3);
      assert.match(cap.err.join('\n'), /Error: follow-up card not delivered \(disabled\)/);
    });

    it('topic-task add --origin-task resumes that conversation without a card', async () => {
      const spy = makeSpy({ delivered: true, reason: 'sent' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'Do it.', '--origin-task', 'vi-0123456789ab'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.equal(spy.delivered.length, 0);
      assert.deepEqual(spy.resumed, [['vi-0123456789ab', 'Do it.', undefined, 'T']]);
      assert.deepEqual(cap.out, ['Started a follow-up turn in conversation vi-0123456789ab']);
    });

    it('continues the voice task that queued it when PA_TASK_ID is a vi id', async () => {
      process.env.PA_TASK_ID = 'vi-bbbbbbbbbbbb';
      const spy = makeSpy({ delivered: true, reason: 'sent' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'Follow up.'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.equal(spy.delivered.length, 0);
      assert.deepEqual(spy.resumed, [['vi-bbbbbbbbbbbb', 'Follow up.', undefined, 'T']]);
      assert.deepEqual(cap.out, ['Started a follow-up turn in conversation vi-bbbbbbbbbbbb']);
      assert.ok(cap.err.join('\n').includes('Note: continuing this conversation'));
    });

    it('--new-conversation starts a separate conversation even inside a voice task', async () => {
      process.env.PA_TASK_ID = 'vi-bbbbbbbbbbbb';
      const spy = makeSpy({ delivered: true, reason: 'sent', taskId: 'vi-aaaaaaaaaaaa' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'P', '--new-conversation'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.equal(spy.delivered.length, 1);
      assert.deepEqual(spy.resumed, [['vi-aaaaaaaaaaaa', 'P', undefined, 'T']]);
      assert.ok(!cap.err.join('\n').includes('continuing this conversation'));
    });

    it('ignores a non-vi PA_TASK_ID with a note', async () => {
      process.env.PA_TASK_ID = 't-1234';
      const spy = makeSpy({ delivered: true, reason: 'sent', taskId: 'vi-aaaaaaaaaaaa' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'P'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.equal(spy.delivered.length, 1);
      assert.ok(cap.err.join('\n').includes('Note: ignoring PA_TASK_ID=t-1234'));
    });

    it('rejects --new-conversation together with --origin-task', async () => {
      const spy = makeSpy({ delivered: true, reason: 'sent' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'P', '--origin-task', 'vi-0123456789ab', '--new-conversation'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 2);
      assert.ok(cap.err.join('\n').includes('--new-conversation and --origin-task cannot be combined'));
    });

    it('topic-task add --worker prints the ignored Note', async () => {
      const spy = makeSpy({ delivered: true, reason: 'sent', taskId: 'vi-aaaaaaaaaaaa' });
      const cap = captureConsole();
      try {
        await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'P', '--worker', 'x'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.ok(cap.err.includes('Note: --worker/--model are ignored: the routing brain picks the worker for follow-up turns'));
    });

    it('rejects an invalid prompt with exit 3', async () => {
      const spy = makeSpy({ delivered: true, reason: 'sent' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['add', '123_310', '--title', 'T', '--prompt', 'a\nb'], deps(spy));
      } finally {
        cap.restore();
      }
      assert.equal(code, 3);
      assert.match(cap.err.join('\n'), /task\.prompt must be a single line/);
      assert.equal(spy.delivered.length, 0, 'deliverFn must not be called for an invalid prompt');
      assert.deepEqual(await listTasks(123, 310), []);
    });

    it('lists queued tasks', async () => {
      await appendTask(123, 310, { title: 'Feed the cat', prompt: 'P', createdBy: 'cli' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicTaskCommand(['list', '123_310']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.equal(cap.out.length, 1);
      assert.match(cap.out[0], /^tt-[0-9a-f]{12}  Feed the cat/);
    });

    it('usage errors exit 2', async () => {
      let cap = captureConsole();
      try {
        assert.equal(await topicTaskCommand([]), 2);
        assert.equal(await topicTaskCommand(['add']), 2);
        assert.equal(await topicTaskCommand(['add', '123_310', '--bogus', 'x', '--title', 'T', '--prompt', 'P']), 2);
      } finally {
        cap.restore();
      }
      cap = captureConsole();
      try {
        assert.equal(await topicNoteCommand(['wat']), 2);
        assert.equal(await topicEventsCommand([]), 2);
      } finally {
        cap.restore();
      }
    });

    it('unknown or ambiguous topic key exits 3', async () => {
      let cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['999']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 3);
      assert.match(cap.err.join('\n'), /unknown or ambiguous topic key/);

      // Ambiguous bare thread: two chat ids claim thread 310.
      await appendTopicEvent(456, 310, { kind: 'wave_done' });
      await appendTopicEvent(123, 310, { kind: 'wave_done' });
      cap = captureConsole();
      try {
        code = await topicTaskCommand(['list', '310']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 3);
    });
  });

  describe('pa topic-note', () => {
    it('topic-note add writes an OPEN note to the store', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicNoteCommand(['add', '123_310', 'Buy milk']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.match(cap.out[0], /^Added n-[0-9a-f]{8} \(OPEN\)$/);

      const notes = await listNotes(123, 310);
      assert.equal(notes.length, 1);
      assert.match(notes[0].key, /^n-[0-9a-f]{8}$/);
      assert.equal(notes[0].text, 'Buy milk');
      assert.equal(notes[0].status, 'OPEN');
    });

    it('respects --key and --expires', async () => {
      let cap = captureConsole();
      try {
        assert.equal(await topicNoteCommand(['add', '123_310', 'feed the cat', '--key', 'feed-cat', '--expires', '2026-09-30']), 0);
      } finally {
        cap.restore();
      }
      const notes = await listNotes(123, 310);
      assert.equal(notes.length, 1);
      assert.equal(notes[0].key, 'feed-cat');
      assert.equal(notes[0].text, 'feed the cat');
      assert.equal(notes[0].expires, '2026-09-30');

      // Key grammar and expiry-format validation are usage errors (exit 2).
      cap = captureConsole();
      let code: number;
      try {
        code = await topicNoteCommand(['add', '123_310', 'x', '--key', 'Bad_Key']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 2);
      cap = captureConsole();
      try {
        code = await topicNoteCommand(['add', '123_310', 'x', '--expires', '09/30/2026']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 2);
    });

    it('rejects a duplicate key with exit 3', async () => {
      const cap = captureConsole();
      try {
        assert.equal(await topicNoteCommand(['add', '123_310', 'one', '--key', 'dup']), 0);
        assert.equal(await topicNoteCommand(['add', '123_310', 'two', '--key', 'dup']), 3);
      } finally {
        cap.restore();
      }
      assert.match(cap.err.join('\n'), /note key already exists: dup/);
    });

    it('topic-note close flips OPEN to DONE', async () => {
      let cap = captureConsole();
      try {
        assert.equal(await topicNoteCommand(['add', '123_310', 'water the plants', '--key', 'plants']), 0);
      } finally {
        cap.restore();
      }

      cap = captureConsole();
      let code: number;
      try {
        code = await topicNoteCommand(['close', '123_310', 'plants']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      let notes = await listNotes(123, 310);
      assert.equal(notes[0].status, 'DONE');

      // Closing again (already DONE) is a store rejection, exit 3.
      cap = captureConsole();
      try {
        code = await topicNoteCommand(['close', '123_310', 'plants']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 3);
      assert.match(cap.err.join('\n'), /no OPEN note with key plants/);
      notes = await listNotes(123, 310);
      assert.equal(notes[0].status, 'DONE', 'still DONE after the rejected re-close');
    });

    it('topic-note list prints OPEN and DONE notes', async () => {
      let cap = captureConsole();
      try {
        assert.equal(await topicNoteCommand(['add', '123_310', 'first note', '--key', 'first']), 0);
        assert.equal(await topicNoteCommand(['add', '123_310', 'second note', '--key', 'second']), 0);
        assert.equal(await topicNoteCommand(['close', '123_310', 'first']), 0);
      } finally {
        cap.restore();
      }
      cap = captureConsole();
      let code: number;
      try {
        code = await topicNoteCommand(['list', '123_310']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.equal(cap.out.length, 2);
      assert.equal(cap.out[0], 'DONE first — first note');
      assert.equal(cap.out[1], 'OPEN second — second note');
    });

    it('resolves a bare thread id through the CLI', async () => {
      await appendTopicEvent(123, 310, { kind: 'wave_done' });
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicNoteCommand(['add', '310', 'via bare thread']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      const notes = await listNotes(123, 310);
      assert.equal(notes.length, 1);
      assert.equal(notes[0].text, 'via bare thread');
    });
  });

  describe('pa topic-events', () => {
    it('topic-events renders newest last', async () => {
      await appendTopicEvent(123, 310, { kind: 'task_queued', ref: 'tt-000000000001', detail: 'T' });
      await topicNoteCommand(['add', '123_310', 'a note']);

      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['123_310']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      // Chronological order: the task was queued before the note was added.
      assert.equal(cap.out.length, 2);
      assert.match(cap.out[0], /task_queued/);
      assert.match(cap.out[1], /note_added/);
    });

    it('prints a no-events line for a fresh topic', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['123_310']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.match(cap.out.join('\n'), /No events/);
    });
  });

  describe('pa topic-events add (phase 4 §4.5)', () => {
    it('happy path appends an area_proposed event readable through the read form', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['add', '123_310', '--kind', 'area_proposed', '--ref', 'vi-abc123', '--detail', 'Gardening | route_task --create-topic']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      assert.match(cap.out.join('\n'), /^Added area_proposed event to 123_310$/);

      const events = await readTopicEvents(123, 310);
      assert.equal(events.length, 1);
      assert.equal(events[0].kind, 'area_proposed');
      assert.equal(events[0].ref, 'vi-abc123');
      assert.equal(events[0].detail, 'Gardening | route_task --create-topic');
    });

    it('an unknown --kind exits 2', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['add', '123_310', '--kind', 'task_exorcised']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 2);
      assert.match(cap.err.join('\n'), /--kind must be one of/);
    });

    it('a missing --kind exits 2', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['add', '123_310']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 2);
    });

    it('a missing topicKey exits 2', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['add', '--kind', 'area_proposed']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 2);
    });

    it('an unusable (non-key) topicKey exits 2 — the add verb\'s usage rule, not the read form\'s exit 3', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['add', 'hello', '--kind', 'area_proposed']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 2);
      assert.match(cap.err.join('\n'), /unknown or ambiguous topic key/);
    });

    it('an unrecognized option exits 2', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['add', '123_310', '--kind', 'area_proposed', '--bogus', 'x']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 2);
    });

    it('a throw out of appendTopicEvent maps to exit 3 (handler seam, bypassing CLI validation)', async () => {
      // The lib-level enum validator throws on an unknown kind — unreachable
      // through the CLI (kind is validated first), so force a lib throw at the
      // write seam instead: `<PA_HOME>/topic-events` exists as a FILE, so
      // appendTopicEvent's mkdir/append fails and the handler's catch runs.
      const { writeFile: wf } = await import('fs/promises');
      await wf(join(dir, 'topic-events'), 'not a directory', 'utf8');

      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['add', '123_310', '--kind', 'area_proposed', '--ref', 'vi-x', '--detail', 'd']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 3, 'a lib-level throw must surface as exit 3, not 0 or 2');
      assert.match(cap.err.join('\n'), /Error: /);
    });

    it('the read form still works and the enum gate still rejects a bad kind at the lib layer', async () => {
      const cap = captureConsole();
      let code: number;
      try {
        code = await topicEventsCommand(['123_310']);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0);
      await assert.rejects(
        appendTopicEvent(123, 310, { kind: 'not_a_kind' as never }),
        /unknown topic event kind/,
      );
    });
  });
});
