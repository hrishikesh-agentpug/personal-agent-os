/**
 * Bridge-writer tests (AI-201 WP-B, §12 row B): the §7 route-queue.jsonl
 * byte shape (exact keys in the spec's order, id/ts formats) under concurrent
 * appends, and the §7 target injection text verbatim.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendRouteEntry,
  buildAttachmentsSegment,
  buildAnswerPointerText,
  buildDeviceSegment,
  buildFeedbackFraming,
  buildForkFraming,
  buildTargetInjectionText,
  FEEDBACK_TURN_CONTRACT,
  FORK_TURN_CONTRACT,
  isFeedbackShapedText,
  WORK_CONTRACT,
  registerRouteQueueKick,
} from '../bridge-writer.js';
import { readTopics } from '../routes.js';

interface Fixture {
  queuePath: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-bridge-'));
  return { queuePath: join(dir, 'route-queue.jsonl'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function readLines(queuePath: string): unknown[] {
  const raw = readFileSync(queuePath, 'utf8');
  return raw
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

describe('appendRouteEntry', () => {
  it('writes the §7 shape: exact keys in spec order with fresh ids', async () => {
    const fx = makeFixture();
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        taskId: 'vi-0123456789ab',
        tenantId: 't-424242',
        chatId: -1001234567890,
        threadId: 1040,
        text: 'injection text',
      });
      // Object.keys order = insertion order = the §7 line's key order.
      assert.deepEqual(Object.keys(entry), [
        'q_id', 'ts', 'task_id', 'tenant_id', 'chat_id', 'thread_id', 'text', 'ref_id',
      ]);
      assert.match(entry.q_id, /^rq-[0-9a-f]{12}$/);
      assert.match(entry.ref_id, /^s-[0-9a-f]{12}$/);
      assert.doesNotThrow(() => new Date(entry.ts).toISOString());
      assert.equal(entry.ts.endsWith('Z'), true);

      const lines = readLines(fx.queuePath);
      assert.equal(lines.length, 1);
      assert.deepEqual(lines[0], {
        q_id: entry.q_id,
        ts: entry.ts,
        task_id: 'vi-0123456789ab',
        tenant_id: 't-424242',
        chat_id: -1001234567890,
        thread_id: 1040,
        text: 'injection text',
        ref_id: entry.ref_id,
      });
    } finally {
      fx.cleanup();
    }
  });

  it('mints a fresh q_id and ref_id per line', async () => {
    const fx = makeFixture();
    try {
      const first = await appendRouteEntry(fx.queuePath, {
        taskId: 'vi-aaaaaaaaaaaa', tenantId: 't-1', chatId: -1, threadId: 1, text: 'one',
      });
      const second = await appendRouteEntry(fx.queuePath, {
        taskId: 'vi-bbbbbbbbbbbb', tenantId: 't-1', chatId: -1, threadId: 1, text: 'two',
      });
      assert.notEqual(first.q_id, second.q_id);
      assert.notEqual(first.ref_id, second.ref_id);
      assert.equal(readLines(fx.queuePath).length, 2);
    } finally {
      fx.cleanup();
    }
  });

  it('survives concurrent appends with no torn lines', async () => {
    const fx = makeFixture();
    try {
      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          appendRouteEntry(fx.queuePath, {
            taskId: `vi-${String(i).padStart(12, '0')}`,
            tenantId: 't-1',
            chatId: -1001,
            threadId: i,
            text: `concurrent ${i}`,
          })
        )
      );
      const lines = readLines(fx.queuePath);
      assert.equal(lines.length, 8);
      const ids = new Set(lines.map((l) => (l as { q_id: string }).q_id));
      assert.equal(ids.size, 8);
    } finally {
      fx.cleanup();
    }
  });

  it('survives a lock held externally past one retry budget (AI-237: ELOCKED flake)', async () => {
    const fx = makeFixture();
    try {
      // Simulate a cross-process holder: proper-lockfile's lock resource is
      // the `<file>.lock` DIRECTORY. Holding it makes every acquisition
      // attempt fail ELOCKED until it is removed. Hold it for 2.4s — past the
      // pre-AI-237 retry budget (5 retries ≈ 1.25s of backoff, the config that
      // produced 'Lock file is already being held' in 3 of 5 full-suite runs)
      // but inside the current serialized budget (~3.75s). Under the old code
      // all four appends exhausted retries and rejected with ELOCKED.
      const lockDir = `${fx.queuePath}.lock`;
      mkdirSync(lockDir);
      const appends = Array.from({ length: 4 }, (_, i) =>
        appendRouteEntry(fx.queuePath, {
          taskId: `vi-${String(i).padStart(12, '0')}`,
          tenantId: 't-1',
          chatId: -1001,
          threadId: i,
          text: `blocked ${i}`,
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 2_400));
      rmdirSync(lockDir);
      // allSettled, not Promise.all: an early rejection must not leave the
      // sibling appends to reject unhandled after the test settles.
      const settled = await Promise.allSettled(appends);
      assert.deepEqual(
        settled.map((s) => s.status),
        ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'],
        settled.map((s) => (s.status === 'rejected' ? String(s.reason) : s.status)).join(',')
      );
      assert.equal(readLines(fx.queuePath).length, 4);
    } finally {
      fx.cleanup();
    }
  });
});

describe('§7 injection texts', () => {
  const REPO = '<repo>';

  it('target text carries the verbatim worker-instruction shape', () => {
    const text = buildTargetInjectionText({
      taskId: 'vi-0123456789ab',
      requestText: 'Renew my passport appointment',
      reason: 'operator reroute',
      repoRoot: REPO,
    });
    assert.ok(
      text.includes('[Voice task vi-0123456789ab routed from inbox — reason: operator reroute]'),
      text
    );
    assert.ok(text.includes('Renew my passport appointment.'));
    assert.ok(
      text.includes(`python "${REPO}/projects/voice-inbox/scripts/task_telemetry.py" start --task vi-0123456789ab`),
      text
    );
    assert.ok(
      text.includes(`python "${REPO}/projects/voice-inbox/scripts/task_input.py" create --help`),
      text
    );
    assert.ok(text.includes('a typed widget, never chat text or HTML.'));
    assert.ok(
      text.includes(
        'Choose the topic autonomously — never ask which (torn: the closest match; ' +
          'state the reason); if it proves wrong mid-task, move it silently:'
      )
    );
    assert.ok(
      text.includes(`python "${REPO}/projects/voice-inbox/scripts/task_complete.py" --task vi-0123456789ab --summary "<the complete answer>"`),
      text
    );
    assert.ok(
      text.includes(
        'The summary is what the operator reads: every substantive detail, no trimming; ' +
          'strip only technical narration (tool names, paths, commands).'
      ),
      text
    );
    assert.ok(
      text.includes(
        'Also pass --short "<the verdict, not the reasoning>" — one or two plain ' +
          'sentences for a non-technical reader, in the product\'s own terms; never ' +
          'a truncated start, never capped.'
      ),
      text
    );
    assert.ok(
      text.includes(
        'Never narrate internal housekeeping (brain upkeep, claims, gates, telemetry) — do it silently; page via pa ping only if the operator must act.'
      ),
      text
    );
    assert.ok(
      text.includes(
        'Format richly (the card renders markdown): blank lines between points, ' +
          '### headings, **bold**, - or 1) lists, |---| pipe tables, code fences, ' +
          'bare links, or a --structured call action for a phone number.'
      ),
      text
    );
    // Light/dark theme (2026-09-16): the answer card follows the device's light
    // or dark setting, so a custom-HTML answer must not fix its own colours.
    // Pinned with its neighbours so the clause cannot drift out of the format
    // guidance.
    assert.ok(
      text.includes('bare links, or a --structured call action for a phone number. A long --summary with only paragraphs and no markdown marker is refused at close — plain language is about jargon, not about refusing bullets. Never hard-code colours in HTML. Keep the conversation'),
      text
    );
    // AI-234: the --suggest quick-reply-chip teaching sits in the
    // task_complete.py tail, byte-synced to route_task.py's
    // TARGET_INJECTION_TEMPLATE (the sync-twins test pins the pair).
    assert.ok(
      text.includes(
        'Pass --suggest "<plain follow-up>" (0..4, ≤40 chars each, plain ' +
          'words only; non-plain dropped); omit when nothing natural follows.'
      ),
      text
    );
  });
});

describe('appendRouteEntry — optional verb fields (§4)', () => {
  it('omits kind/worker_resource entirely when not supplied', async () => {
    const fx = makeFixture();
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        taskId: 'vi-0123456789ab',
        tenantId: 't-1',
        chatId: -1,
        threadId: 1,
        text: 'plain route',
      });
      assert.deepEqual(Object.keys(entry), [
        'q_id', 'ts', 'task_id', 'tenant_id', 'chat_id', 'thread_id', 'text', 'ref_id',
      ]);
      assert.equal('kind' in entry, false);
      assert.equal('worker_resource' in entry, false);
      assert.equal('worker_dispatch_id' in entry, false);
    } finally {
      fx.cleanup();
    }
  });

  it('appends kind/worker_resource after ref_id, in that order, when supplied — never as null', async () => {
    const fx = makeFixture();
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        taskId: 'vi-0123456789ab',
        tenantId: 't-1',
        chatId: -1001234567890,
        threadId: 2002,
        text: '[Voice inbox task vi-0123456789ab cancelled by the operator]',
        kind: 'cancel',
        workerResource: 'topic--1001234567890_2002-th1',
      });
      assert.deepEqual(Object.keys(entry), [
        'q_id', 'ts', 'task_id', 'tenant_id', 'chat_id', 'thread_id', 'text', 'ref_id', 'kind', 'worker_resource',
      ]);
      assert.equal(entry.kind, 'cancel');
      assert.equal(entry.worker_resource, 'topic--1001234567890_2002-th1');
      assert.equal('worker_dispatch_id' in entry, false);
      const lines = readLines(fx.queuePath);
      assert.deepEqual(Object.keys(lines[0] as Record<string, unknown>), [
        'q_id', 'ts', 'task_id', 'tenant_id', 'chat_id', 'thread_id', 'text', 'ref_id', 'kind', 'worker_resource',
      ]);
    } finally {
      fx.cleanup();
    }
  });

  it('appends worker_dispatch_id last when supplied alongside worker_resource (11-key order)', async () => {
    const fx = makeFixture();
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        taskId: 'vi-0123456789ab',
        tenantId: 't-1',
        chatId: -1001234567890,
        threadId: 2002,
        text: '[Voice inbox task vi-0123456789ab cancelled by the operator]',
        kind: 'cancel',
        workerResource: 'topic--1001234567890_2002-th1',
        workerDispatchId: 'a1b2c3d4e5f6',
      });
      assert.deepEqual(Object.keys(entry), [
        'q_id', 'ts', 'task_id', 'tenant_id', 'chat_id', 'thread_id', 'text', 'ref_id',
        'kind', 'worker_resource', 'worker_dispatch_id',
      ]);
      assert.equal(entry.worker_dispatch_id, 'a1b2c3d4e5f6');
      const lines = readLines(fx.queuePath);
      assert.deepEqual(Object.keys(lines[0] as Record<string, unknown>), [
        'q_id', 'ts', 'task_id', 'tenant_id', 'chat_id', 'thread_id', 'text', 'ref_id',
        'kind', 'worker_resource', 'worker_dispatch_id',
      ]);
    } finally {
      fx.cleanup();
    }
  });
});

describe('appendRouteEntry — steer entries (auth broker)', () => {
  const AUTH_SENTENCE =
    'If a tool needs authorization (URL, code, key, password, or an unanswerable ' +
    'yes/no): pa auth request with the shape, pa auth wait, then re-run ' +
    'non-interactively — never stall or ask in chat. ';

  it('a steer append yields exactly the 11 keys in order', async () => {
    const fx = makeFixture();
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        taskId: 'vi-0123456789ab',
        tenantId: 't-1',
        chatId: -1001234567890,
        threadId: 29,
        text: 'answer-resume steer text',
        kind: 'steer',
        steerMode: 'queue',
        steerConversation: 'vi-0123456789ab',
      });
      assert.deepEqual(Object.keys(entry), [
        'q_id', 'ts', 'task_id', 'tenant_id', 'chat_id', 'thread_id', 'text', 'ref_id',
        'kind', 'steer_mode', 'steer_conversation',
      ]);
      assert.equal(entry.kind, 'steer');
      assert.equal(entry.steer_mode, 'queue');
      assert.equal(entry.steer_conversation, 'vi-0123456789ab');
      const lines = readLines(fx.queuePath);
      assert.deepEqual(Object.keys(lines[0] as Record<string, unknown>), [
        'q_id', 'ts', 'task_id', 'tenant_id', 'chat_id', 'thread_id', 'text', 'ref_id',
        'kind', 'steer_mode', 'steer_conversation',
      ]);
    } finally {
      fx.cleanup();
    }
  });

  it('buildTargetInjectionText contains the §3.7(a) authorization sentence exactly once', () => {
    const text = buildTargetInjectionText({
      taskId: 'vi-0123456789ab',
      requestText: 'Renew my passport appointment',
      reason: 'operator reroute',
      repoRoot: '<repo>',
    });
    assert.ok(text.includes(AUTH_SENTENCE), text);
    const occurrences = text.split(AUTH_SENTENCE).length - 1;
    assert.equal(occurrences, 1);
  });

  it('v7 type twins: steer_by/resume are tail keys this writer NEVER writes', async () => {
    // Contract v7 (routing-brain-owns-dispatch, 2026-10-19): the entry shape
    // grew steer_by/resume between steer_conversation and fallback_from —
    // but only route_task.py and the drain write them. The writer's output
    // stays byte-shaped: a steer append gains NO provenance keys.
    const fx = makeFixture();
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        taskId: 'vi-0123456789ab',
        tenantId: 't-1',
        chatId: -1,
        threadId: 1,
        text: 'plain',
        kind: 'steer',
        steerMode: 'queue',
        steerConversation: 'vi-0123456789ab',
      });
      assert.equal('steer_by' in entry, false, 'the writer never stamps steer_by');
      assert.equal('resume' in entry, false, 'the writer never stamps resume');
      const raw = readFileSync(fx.queuePath, 'utf8').trim();
      assert.ok(!raw.includes('"steer_by"') && !raw.includes('"resume"'), raw);
    } finally {
      fx.cleanup();
    }
  });

  it('buildAnswerPointerText renders the exact sentence', () => {
    const text = buildAnswerPointerText({ requestId: 'ir-0123456789ab', answerPointer: '/tmp/x/ir-0123456789ab.txt' });
    assert.equal(
      text,
      'Answer for ir-0123456789ab is at /tmp/x/ir-0123456789ab.txt — read it; never repeat its value in chat.'
    );
  });
});

describe('injection texts — conversation summary flags (AI-222)', () => {
  const REPO = '<repo>';
  const SUMMARY_SEGMENT =
    "Keep the conversation's three summary lines current (whole " +
    "conversation, not just this turn): the title names its overall subject " +
    'and moves ONLY when the whole conversation genuinely does — never ' +
    'because the latest ask is new; the recap names that subject and where ' +
    'things stand now; when unsure, resend the stored lines. Pass --title ' +
    '(short noun phrase, ≤60 chars, never request transcription), --recap ' +
    "(1-2 plain sentences on overall status) and --next (operator's next step " +
    'only; omitted when nothing runnable by operator) to task_complete.py, ' +
    'and the same three flags to task_input.py create whenever you ask a ' +
    'question.';
  it('buildTargetInjectionText contains the AI-222 segment exactly once', () => {
    const text = buildTargetInjectionText({
      taskId: 'vi-0123456789ab',
      requestText: 'Renew my passport appointment',
      reason: 'operator reroute',
      repoRoot: REPO,
    });
    assert.ok(text.includes(SUMMARY_SEGMENT), text);
    assert.equal(text.split(SUMMARY_SEGMENT).length - 1, 1, text);
    // AI-234: the --suggest teaching now trails the AI-222 segment; the
    // --structured teaching (P1) closes the text.
    assert.ok(text.includes('omit when nothing natural follows.'), text);
    assert.ok(
      text.endsWith('For comparison/listing/guide/form-set/summary answers, pass --structured <json> (task_complete.py --help). '),
      text
    );
  });
});

describe('target injection text — conversation briefing slot (2026-09-10)', () => {
  const REPO = '<repo>';
  const BASE_INPUT = {
    taskId: 'vi-0123456789ab',
    requestText: 'Renew my passport appointment',
    reason: 'operator reroute',
    repoRoot: REPO,
  };

  it('superset invariant: an absent briefing renders byte-identically to an empty one', () => {
    const withoutField = buildTargetInjectionText(BASE_INPUT);
    const withEmpty = buildTargetInjectionText({ ...BASE_INPUT, conversationBriefing: '' });
    assert.equal(withoutField, withEmpty);
  });

  it('superset invariant: an absent feedback renders byte-identically to an undefined one', () => {
    const target = buildTargetInjectionText(BASE_INPUT);
    assert.equal(target, buildTargetInjectionText({ ...BASE_INPUT, feedback: undefined }));
  });

  it('a supplied briefing renders once, after the request text (dispatch primacy, 2026-10-19)', () => {
    const text = buildTargetInjectionText({ ...BASE_INPUT, conversationBriefing: 'B\n' });
    const needle = 'Renew my passport appointment. B\n[Voice task vi-0123456789ab routed from inbox — reason: operator reroute]';
    assert.ok(text.includes(needle), text);
    assert.equal(text.split(needle).length - 1, 1, text);
  });

  it('a briefing does not disturb the trailing --suggest sentence (AI-234)', () => {
    const text = buildTargetInjectionText({ ...BASE_INPUT, conversationBriefing: 'B\n' });
    assert.ok(text.includes('omit when nothing natural follows.'), text);
    assert.ok(
      text.endsWith('For comparison/listing/guide/form-set/summary answers, pass --structured <json> (task_complete.py --help). '),
      text
    );
  });

});

describe('feedback framing (2026-09-13)', () => {
  const REPO = '<repo>';
  const SURFACE =
    'This task arrives from the voice-inbox app — our own PWA (long-press ' +
    'menus, custom sheets, inline widgets); design UI ' +
    "answers for that surface, not Telegram's Bot-API constraints. ";
  const BASE_INPUT_ORIGINAL = {
    taskId: 'vi-0123456789ab',
    requestText: 'Renew my passport appointment',
    reason: 'operator reroute',
    repoRoot: REPO,
  };

  it('buildFeedbackFraming renders the pinned conversation/task/title vectors', () => {
    assert.equal(
      buildFeedbackFraming({ about: 'vi-abcdef123456', title: 'Strava caption', level: 'conversation', conversationId: 'vi-abcdef123456' }),
      '(operator feedback about voice-inbox conversation vi-abcdef123456, "Strava caption")'
    );
    assert.equal(
      buildFeedbackFraming({ about: 'vi-abcdef123456', title: null, level: 'conversation', conversationId: 'vi-abcdef123456' }),
      '(operator feedback about voice-inbox conversation vi-abcdef123456)'
    );
    assert.equal(
      buildFeedbackFraming({ about: 'vi-0123456789ab', title: 'Say "hi" <again>', level: 'task', conversationId: 'vi-fedcba987654' }),
      '(operator feedback about voice-inbox task vi-0123456789ab, "Say \'hi\' <again>")'
    );
  });

  it('buildTargetInjectionText renders the request first, framing between it and the surface sentence (dispatch primacy, 2026-10-19)', () => {
    const text = buildTargetInjectionText({
      ...BASE_INPUT_ORIGINAL,
      feedback: { about: 'vi-abcdef123456', title: 'Strava caption', level: 'task', conversationId: 'vi-fedcba987654' },
    });
    const needle =
      'Renew my passport appointment. ' +
      '(operator feedback about voice-inbox task vi-abcdef123456, "Strava caption") ' +
      FEEDBACK_TURN_CONTRACT +
      '[Voice task vi-0123456789ab routed from inbox — reason: operator reroute] This task arrives';
    assert.ok(text.includes(needle), text);
    assert.equal(text.split(SURFACE).length - 1, 1, text);
  });

  it('the target builder carries the surface sentence exactly once, unconditionally, with NO feedback', () => {
    const target = buildTargetInjectionText(BASE_INPUT_ORIGINAL);
    const targetWithBriefing = buildTargetInjectionText({ ...BASE_INPUT_ORIGINAL, conversationBriefing: 'B\n' });
    for (const text of [target, targetWithBriefing]) {
      assert.equal(text.split(SURFACE).length - 1, 1, text);
    }
  });

  it('known-bad: the bracketed-form regex discriminates a real framing render from a bracketed twin', () => {
    const text = buildTargetInjectionText({
      ...BASE_INPUT_ORIGINAL,
      feedback: { about: 'vi-abcdef123456', title: 'T', level: 'conversation', conversationId: 'vi-abcdef123456' },
    });
    const paren = '(operator feedback about voice-inbox conversation vi-abcdef123456, "T")';
    // The real render: parenthesized framing present, bracketed form absent.
    assert.ok(text.includes(paren), text);
    assert.equal(
      /Renew my passport appointment\. \[Voice[^\]\n]*vi-[0-9a-f]{12}[^\]\n]*operator feedback/i.test(text),
      false,
      text
    );
    // The deliberately bracketed twin MUST match the same regex — proving the
    // negative assertion above can actually fail (a check seen to fail).
    const bracketed = text.replace(paren, '[Voice task vi-abcdef123456 operator feedback]');
    assert.equal(
      /Renew my passport appointment\. \[Voice[^\]\n]*vi-[0-9a-f]{12}[^\]\n]*operator feedback/i.test(bracketed),
      true,
      bracketed
    );
  });
});

describe('fork framing (schema v30, 2026-12-07)', () => {
  const REPO = '<repo>';
  const BASE = {
    taskId: 'vi-0123456789ab',
    requestText: 'Renew my passport appointment',
    reason: 'operator reroute',
    repoRoot: REPO,
  };

  it('buildForkFraming renders the pinned title/no-title/sanitize vectors', () => {
    assert.equal(
      buildForkFraming({ from: 'vi-abcdef123456', title: 'ACS pack' }),
      '(this conversation was forked by the operator from voice-inbox conversation vi-abcdef123456, "ACS pack")'
    );
    assert.equal(
      buildForkFraming({ from: 'vi-abcdef123456', title: null }),
      '(this conversation was forked by the operator from voice-inbox conversation vi-abcdef123456)'
    );
    assert.equal(
      buildForkFraming({ from: 'vi-abcdef123456', title: 'Say "hi"  <again>' }),
      '(this conversation was forked by the operator from voice-inbox conversation vi-abcdef123456, "Say \'hi\' <again>")'
    );
  });

  it('a fork turn renders the fork framing + contract in the framing slot and KEEPS the standing work order', () => {
    const framing = buildForkFraming({ from: 'vi-abcdef123456', title: 'ACS pack' }) + ' ' + FORK_TURN_CONTRACT;
    const text = buildTargetInjectionText({ ...BASE, fork: { from: 'vi-abcdef123456', title: 'ACS pack' } });
    assert.ok(text.includes(framing), text);
    assert.ok(text.includes(WORK_CONTRACT), text);
    assert.ok(!text.includes(FEEDBACK_TURN_CONTRACT), text);
  });

  it('a fork whose request text is feedback-shaped still renders the fork framing + standing order (fork wins over the unmarked shape)', () => {
    const text = buildTargetInjectionText({
      ...BASE,
      requestText: 'the feedback on this conversation was wrong',
      fork: { from: 'vi-abcdef123456', title: null },
    });
    assert.ok(
      text.includes(buildForkFraming({ from: 'vi-abcdef123456', title: null }) + ' ' + FORK_TURN_CONTRACT),
      text
    );
    assert.ok(text.includes(WORK_CONTRACT), text);
    assert.ok(!text.includes(FEEDBACK_TURN_CONTRACT), text);
  });

  it('fork + feedback both set: the fork framing wins and the feedback contract is absent', () => {
    const text = buildTargetInjectionText({
      ...BASE,
      fork: { from: 'vi-abcdef123456', title: null },
      feedback: { about: 'vi-abcdef123456', title: 'T', level: 'conversation', conversationId: 'vi-abcdef123456' },
    });
    assert.ok(
      text.includes(buildForkFraming({ from: 'vi-abcdef123456', title: null }) + ' ' + FORK_TURN_CONTRACT),
      text
    );
    assert.ok(!text.includes(FEEDBACK_TURN_CONTRACT), text);
  });

  it('superset invariant: fork absent renders byte-identical to the render without the key', () => {
    assert.equal(
      buildTargetInjectionText({ ...BASE, fork: undefined }),
      buildTargetInjectionText(BASE)
    );
    assert.equal(
      buildTargetInjectionText({ ...BASE, fork: undefined, feedbackShaped: true }),
      buildTargetInjectionText({ ...BASE, feedbackShaped: true })
    );
  });
});

describe('feedback-turn contract (2026-10-25, vi-c98d2401f334)', () => {
  // The five brief cases, TS twin: every feedback turn renders
  // FEEDBACK_TURN_CONTRACT where the standing execution order stood, and the
  // contract rides inside the framing segment too (the lean path's seam).
  // Python renders byte-identically — pinned by sync-twins.test.ts's
  // contract/word-list pins plus the shared template pin.
  const REPO = '<repo>';
  const BASE = {
    taskId: 'vi-0123456789ab',
    requestText: 'Renew my passport appointment',
    reason: 'operator reroute',
    repoRoot: REPO,
  };
  const EXECUTE = 'Execute exactly';

  it('feedback_ref turn: contract in framing + work_contract slot, no execute order', () => {
    const text = buildTargetInjectionText({
      ...BASE,
      feedback: { about: 'vi-abcdef123456', title: 'Strava caption', level: 'conversation', conversationId: 'vi-abcdef123456' },
    });
    const paren = '(operator feedback about voice-inbox conversation vi-abcdef123456, "Strava caption")';
    assert.ok(text.includes(paren + ' ' + FEEDBACK_TURN_CONTRACT + '[Voice task vi-0123456789ab routed from inbox — reason: operator reroute] This task arrives'), text);
    assert.ok(text.includes(FEEDBACK_TURN_CONTRACT + 'Run first:'), text);
    assert.ok(!text.includes(EXECUTE), text);
    // The contract appears exactly twice: framing segment + work_contract slot.
    assert.equal(text.split(FEEDBACK_TURN_CONTRACT).length - 1, 2, text);
  });

  it('unmarked feedback-shaped turn: bare contract, no parenthetical, no execute order', () => {
    const text = buildTargetInjectionText({
      ...BASE,
      requestText: 'When I give feedback on some thread, it starts doing the work of the thread instead of diagnosing',
    });
    const needle = 'thread instead of diagnosing. ' + FEEDBACK_TURN_CONTRACT + '[Voice task vi-0123456789ab routed from inbox — reason: operator reroute] This task arrives';
    assert.ok(text.includes(needle), text);
    assert.ok(text.includes(FEEDBACK_TURN_CONTRACT + 'Run first:'), text);
    assert.ok(!text.includes(EXECUTE), text);
    assert.ok(!text.includes('operator feedback about'), text);
    assert.equal(text.split(FEEDBACK_TURN_CONTRACT).length - 1, 2, text);
  });

  it('feedbackShaped flag carries the contract through a caller-side clamp', () => {
    // buildTargetInjectionTextWithBriefing clamps long requests; the clamped
    // text may lose the shape words, so detection rides the pre-computed flag
    // (route_task.py always detects on the stored task text).
    const text = buildTargetInjectionText({
      ...BASE,
      requestText: '… read the full request via task_request.py show',
      feedbackShaped: true,
    });
    assert.ok(text.includes(FEEDBACK_TURN_CONTRACT + 'Run first:'), text);
    assert.ok(!text.includes(EXECUTE), text);
  });

  it('plain work order renders byte-identically to the pre-change text', () => {
    const text = buildTargetInjectionText(BASE);
    assert.ok(text.includes("Execute exactly the operator's request text — it is the task."), text);
    assert.ok(!text.includes(FEEDBACK_TURN_CONTRACT), text);
  });

  it('status chase keeps the original work contract (chase framing wins)', () => {
    const text = buildTargetInjectionText({ ...BASE, requestText: 'is it done?' });
    assert.ok(text.includes("Execute exactly the operator's request text"), text);
    assert.ok(!text.includes(FEEDBACK_TURN_CONTRACT), text);
  });

  it('"feedback on my resume" is NOT feedback-shaped — no system word', () => {
    const text = buildTargetInjectionText({ ...BASE, requestText: 'give me feedback on my resume draft' });
    assert.ok(text.includes("Execute exactly the operator's request text"), text);
    assert.ok(!text.includes(FEEDBACK_TURN_CONTRACT), text);
  });

  it('isFeedbackShapedText vector table (word boundaries + system-word AND)', () => {
    const cases: Array<[string, boolean]> = [
      ['feedback on the thread', true],
      ['When I give feedback on some thread, it starts doing the work of the thread', true],
      ['feedback about the worker output', true],
      ['FEEDBACK on this conversation', true],
      ['some feedback for the prompt', true],
      ['feedback on routing', true],
      ['give me feedback on my resume draft', false],
      ['feedback', false],
      ['the thread needs work', false],
      ['feedbackful thread', false],
      ['is it done?', false],
      ['', false],
    ];
    for (const [text, expected] of cases) {
      assert.equal(isFeedbackShapedText(text), expected, text);
    }
  });
});

describe('attachments segment (task attachments, 2026-09-13)', () => {
  const REPO = '<repo>';
  const SEGMENT =
    'Attachments (2): D:/x/a.png; D:/x/b.mp4. Open them from disk when the task needs them; ' +
    'audio or video attachments can be transcribed with transcribe_voice.py. ';

  it('target text carries the segment exactly once, after the request and before the surface line', () => {
    const text = buildTargetInjectionText({
      taskId: 'vi-0123456789ab',
      requestText: 'Renew my passport appointment',
      reason: 'operator reroute',
      repoRoot: REPO,
      attachments: ['D:/x/a.png', 'D:/x/b.mp4'],
    });
    const needle = 'Renew my passport appointment. ' + SEGMENT + '[Voice task vi-0123456789ab routed from inbox — reason: operator reroute] This task arrives';
    assert.ok(text.includes(needle), text);
    assert.equal(text.split(SEGMENT).length - 1, 1, text);
  });

  it('target text: absent attachments render byte-identically to an empty list', () => {
    const base = {
      taskId: 'vi-0123456789ab',
      requestText: 'Renew my passport appointment',
      reason: 'operator reroute',
      repoRoot: REPO,
    };
    assert.equal(
      buildTargetInjectionText(base),
      buildTargetInjectionText({ ...base, attachments: [] })
    );
    assert.equal(buildTargetInjectionText(base).includes('Attachments ('), false);
  });
});

describe('device segment (schema v19, 2026-09-30)', () => {
  const REPO = '<repo>';
  // The §2.4 all-fields golden — also the split needle for the once-only
  // position assertions below.
  const SEGMENT =
    "Asked from the operator's device: Android, the installed app (not the browser), " +
    'timezone Asia/Kolkata, locale en-IN. ';
  const DEVICE = {
    device_os: 'Android',
    device_install: 'app' as const,
    device_timezone: 'Asia/Kolkata',
    device_locale: 'en-IN',
  };
  const TARGET_BASE = {
    taskId: 'vi-0123456789ab',
    requestText: 'Renew my passport appointment',
    reason: 'operator reroute',
    repoRoot: REPO,
  };
  const ATTACH_SEGMENT =
    'Attachments (2): D:/x/a.png; D:/x/b.mp4. Open them from disk when the task needs them; ' +
    'audio or video attachments can be transcribed with transcribe_voice.py. ';

  it('buildDeviceSegment renders the §2.4 golden vectors', () => {
    assert.equal(buildDeviceSegment(DEVICE), SEGMENT);
    assert.equal(
      buildDeviceSegment({
        device_os: 'iOS',
        device_install: 'browser',
        device_timezone: 'Europe/Paris',
        device_locale: 'fr-FR',
      }),
      "Asked from the operator's device: iOS, the browser (not an installed app), timezone Europe/Paris, locale fr-FR. "
    );
    assert.equal(
      buildDeviceSegment({
        device_os: 'Windows',
        device_install: null,
        device_timezone: 'Asia/Kolkata',
        device_locale: null,
      }),
      "Asked from the operator's device: Windows, timezone Asia/Kolkata. "
    );
    assert.equal(
      buildDeviceSegment({ device_os: null, device_install: null, device_timezone: null, device_locale: null }),
      ''
    );
  });

  it('target text renders the segment exactly once, between the attachments slot and the surface sentence', () => {
    const text = buildTargetInjectionText({
      ...TARGET_BASE,
      attachments: ['D:/x/a.png', 'D:/x/b.mp4'],
      device: DEVICE,
    });
    assert.equal(text.split(SEGMENT).length - 1, 1, text);
    const needle = 'Renew my passport appointment. ' + ATTACH_SEGMENT + SEGMENT + '[Voice task vi-0123456789ab routed from inbox — reason: operator reroute] This task arrives';
    assert.ok(text.includes(needle), text);
  });

  it('superset invariant: an absent device renders byte-identically to device: undefined and carries no segment', () => {
    const withoutField = buildTargetInjectionText(TARGET_BASE);
    const withUndefined = buildTargetInjectionText({ ...TARGET_BASE, device: undefined });
    assert.equal(withoutField, withUndefined);
    assert.equal(withoutField.includes('Asked from the operator'), false, withoutField);
  });
});

describe('readTopics keeps hidden entries resolvable (phase 4 C11)', () => {
  it('C11: readTopics still resolves a hidden topic, so an explicit --topic stays routable', () => {
    const registry = {
      '-1001234567890': {
        '0': { name: 'General' },
        '5005': { name: 'Old Area', kind: 'standing', hidden: true },
      },
    };
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-bridge-c11-'));
    try {
      const path = join(dir, 'telegram-topic-names.json');
      writeFileSync(path, JSON.stringify(registry));
      const resolved = readTopics(path);
      assert.ok(
        resolved.some((t) => t.key === '-1001234567890_5005' && t.hidden === true),
        JSON.stringify(resolved)
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- Writer-side demux (channel wave W2 WP-3; gates G3.1–G3.4, kick) --------
//
// appendRouteEntry resolves the destination's channel via PA_HOME's registry
// + channels: block and writes into that channel's OWN queue file beside
// queuePath (route-queue.jsonl / route-queue-pwa.jsonl). The fixtures below
// point PA_HOME at a scratch dir and place the queue inside it — paHome()
// reads PA_HOME live, so every append resolves against the fixture.

interface DemuxFixture {
  queuePath: string;
  pwaPath: string;
  cleanup: () => void;
}

function makeDemuxFixture(input?: { registry?: object; configYaml?: string }): DemuxFixture {
  const prevHome = process.env.PA_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-demux-'));
  process.env.PA_HOME = dir;
  writeFileSync(
    join(dir, 'telegram-topic-names.json'),
    JSON.stringify(input?.registry ?? {})
  );
  if (input?.configYaml !== undefined) {
    writeFileSync(join(dir, 'config.yaml'), input.configYaml);
  }
  const viDir = join(dir, 'voice-inbox');
  const queuePath = join(viDir, 'route-queue.jsonl');
  const pwaPath = join(viDir, 'route-queue-pwa.jsonl');
  return {
    queuePath,
    pwaPath,
    cleanup: () => {
      if (prevHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function rawLine(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
}

const DEMUX_INPUT = {
  taskId: 'vi-0123456789ab',
  tenantId: 't-0123456789ab',
  text: '[Voice inbox task vi-0123456789ab] Request: demux me.',
};

describe('appendRouteEntry — writer-side demux (W2)', () => {
  it('G3.1: a pwa-resolved entry lands in route-queue-pwa.jsonl; the telegram file has ZERO lines', async () => {
    const fx = makeDemuxFixture({ registry: { '0': { '5': { name: 'Inbox' } } } });
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: 0,
        threadId: 5,
      });
      assert.equal(entry.chat_id, 0);
      assert.equal(entry.thread_id, 5);
      assert.equal(entry.fallback_from, undefined);
      const pwa = readLines(fx.pwaPath);
      assert.equal(pwa.length, 1);
      assert.equal((pwa[0] as { task_id: string }).task_id, DEMUX_INPUT.taskId);
      // Exact: the telegram file carries no line at all (never even created).
      assert.equal(rawLine(fx.queuePath), '');
    } finally {
      fx.cleanup();
    }
  });

  it('telegram-resolved entries keep landing in route-queue.jsonl unchanged', async () => {
    const fx = makeDemuxFixture();
    try {
      await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: -100111,
        threadId: 29,
      });
      const lines = readLines(fx.queuePath);
      assert.equal(lines.length, 1);
      assert.equal(rawLine(fx.pwaPath), '');
    } finally {
      fx.cleanup();
    }
  });

  it('G3.2: pwa disabled + telegram default_conversation then demoted ids + fallback_from as the LAST key', async () => {
    const fx = makeDemuxFixture({
      registry: {
        '0': { '5': { name: 'Inbox' } },
        '-100111': { '0': 'General' },
      },
      configYaml:
        'channels:\n' +
        '  pwa:\n' +
        '    enabled: false\n' +
        '  telegram:\n' +
        '    default_conversation: "-100111_0"\n',
    });
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: 0,
        threadId: 5,
      });
      assert.equal(entry.chat_id, -100111);
      assert.equal(entry.thread_id, 0);
      assert.equal(entry.fallback_from, '0_5');
      const lines = readLines(fx.queuePath);
      assert.equal(lines.length, 1);
      const line = lines[0] as { chat_id: number; thread_id: number; fallback_from?: string };
      assert.equal(line.chat_id, -100111);
      assert.equal(line.thread_id, 0);
      assert.equal(line.fallback_from, '0_5');
      // Byte-position: fallback_from is the LAST serialized key.
      assert.ok(
        rawLine(fx.queuePath).endsWith('"fallback_from":"0_5"}'),
        rawLine(fx.queuePath)
      );
      assert.equal(rawLine(fx.pwaPath), '');
    } finally {
      fx.cleanup();
    }
  });

  it('G3.3: telegram disabled + pwa default_conversation then reverse demotion lands in the pwa file', async () => {
    const fx = makeDemuxFixture({
      registry: {
        '0': { '0': { name: 'Inbox' } },
        '-100111': { '29': 'Work' },
      },
      configYaml:
        'channels:\n' +
        '  telegram:\n' +
        '    enabled: false\n' +
        '  pwa:\n' +
        '    default_conversation: "0_0"\n',
    });
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: -100111,
        threadId: 29,
      });
      assert.equal(entry.chat_id, 0);
      assert.equal(entry.thread_id, 0);
      assert.equal(entry.fallback_from, '-100111_29');
      const pwa = readLines(fx.pwaPath);
      assert.equal(pwa.length, 1);
      const line = pwa[0] as { chat_id: number; thread_id: number; fallback_from?: string };
      assert.equal(line.chat_id, 0);
      assert.equal(line.thread_id, 0);
      assert.equal(line.fallback_from, '-100111_29');
      assert.ok(
        rawLine(fx.pwaPath).endsWith('"fallback_from":"-100111_29"}'),
        rawLine(fx.pwaPath)
      );
      assert.equal(rawLine(fx.queuePath), '');
    } finally {
      fx.cleanup();
    }
  });

  it('G3.4: both channels disabled then unchanged entry in the resolved channel own file + warn', async () => {
    const fx = makeDemuxFixture({
      registry: { '0': { '5': { name: 'Inbox' } } },
      configYaml:
        'channels:\n' +
        '  pwa:\n' +
        '    enabled: false\n' +
        '  telegram:\n' +
        '    enabled: false\n',
    });
    const prevWarn = console.warn;
    const warns: string[] = [];
    console.warn = (msg?: unknown) => { warns.push(String(msg)); };
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: 0,
        threadId: 5,
      });
      assert.equal(entry.chat_id, 0);
      assert.equal(entry.thread_id, 5);
      assert.equal(entry.fallback_from, undefined);
      const pwa = readLines(fx.pwaPath);
      assert.equal(pwa.length, 1);
      assert.equal((pwa[0] as { chat_id: number }).chat_id, 0);
      assert.equal(rawLine(fx.queuePath), '');
      assert.ok(warns.some((w) => w.includes('[bridge-writer]')), JSON.stringify(warns));
    } finally {
      console.warn = prevWarn;
      fx.cleanup();
    }
  });

  it('a demotion to a same-channel or invalid default_conversation is refused (unchanged + warn)', async () => {
    // telegram disabled; the pwa default_conversation points at a key that
    // resolves TELEGRAM — never an invented destination.
    const fx = makeDemuxFixture({
      registry: {
        '0': { '0': { name: 'Inbox' } },
        '-100111': { '29': 'Work', '7': 'Other' },
      },
      configYaml:
        'channels:\n' +
        '  telegram:\n' +
        '    enabled: false\n' +
        '  pwa:\n' +
        '    default_conversation: "-100111_7"\n',
    });
    const prevWarn = console.warn;
    const warns: string[] = [];
    console.warn = (msg?: unknown) => { warns.push(String(msg)); };
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: -100111,
        threadId: 29,
      });
      assert.equal(entry.chat_id, -100111);
      assert.equal(entry.thread_id, 29);
      assert.equal(entry.fallback_from, undefined);
      assert.ok(rawLine(fx.queuePath) !== '');
      assert.equal(rawLine(fx.pwaPath), '');
      assert.ok(warns.some((w) => w.includes('[bridge-writer]')), JSON.stringify(warns));
    } finally {
      console.warn = prevWarn;
      fx.cleanup();
    }
  });

  // --- dead-target refusal (telegram-residue parity, 2026-11-17) -------------
  // Twin of route_task.py's resolve_append_target DEAD-TARGET refusal: a
  // re-home marker (channel:'telegram' stamp, or hidden:true) on a telegram
  // target means it ESCAPED the upstream remap seams — route-queue.jsonl is a
  // dead write target post-excision, so the append REFUSES loud (the caller's
  // failure handling; the task rides the never-injected fallback sweep) and
  // NEITHER queue file gains a line. Absent-channel rows keep passthrough.

  it('marker-dead (channel stamp) telegram target refuses the append loudly — zero lines in either queue file', async () => {
    const fx = makeDemuxFixture({
      registry: {
        '-100111': { '42': { name: 'Dead topic', channel: 'telegram' } },
      },
    });
    try {
      await assert.rejects(
        appendRouteEntry(fx.queuePath, {
          ...DEMUX_INPUT,
          chatId: -100111,
          threadId: 42,
        }),
        /dead telegram route target/
      );
      assert.equal(rawLine(fx.queuePath), '');
      assert.equal(rawLine(fx.pwaPath), '');
    } finally {
      fx.cleanup();
    }
  });

  it('marker-dead (hidden:true) telegram target refuses the append loudly — zero lines in either queue file', async () => {
    const fx = makeDemuxFixture({
      registry: {
        '-100111': { '42': { name: 'Parked topic', hidden: true } },
      },
    });
    try {
      await assert.rejects(
        appendRouteEntry(fx.queuePath, {
          ...DEMUX_INPUT,
          chatId: -100111,
          threadId: 42,
        }),
        /dead telegram route target/
      );
      assert.equal(rawLine(fx.queuePath), '');
      assert.equal(rawLine(fx.pwaPath), '');
    } finally {
      fx.cleanup();
    }
  });

  it('a demotion INTO a marker-dead default_conversation is refused — unchanged write to the own (pwa) file', async () => {
    // pwa disabled; the telegram default_conversation is marker-dead — the
    // demotion is refused (never demote into the dead file); the entry lands
    // UNCHANGED in the resolved pwa file (the existing demotion-refused
    // doctrine), matching route_task.py's demote-target marker gate.
    const fx = makeDemuxFixture({
      registry: {
        '0': { '5': { name: 'Inbox' } },
        '-100111': { '42': { name: 'Dead topic', channel: 'telegram' } },
      },
      configYaml:
        'channels:\n' +
        '  pwa:\n' +
        '    enabled: false\n' +
        '  telegram:\n' +
        '    default_conversation: "-100111_42"\n',
    });
    const prevWarn = console.warn;
    const warns: string[] = [];
    console.warn = (msg?: unknown) => { warns.push(String(msg)); };
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: 0,
        threadId: 5,
      });
      assert.equal(entry.chat_id, 0);
      assert.equal(entry.thread_id, 5);
      assert.equal(entry.fallback_from, undefined);
      const pwa = readLines(fx.pwaPath);
      assert.equal(pwa.length, 1);
      assert.equal((pwa[0] as { chat_id: number }).chat_id, 0);
      assert.equal(rawLine(fx.queuePath), '');
      assert.ok(warns.some((w) => w.includes('[bridge-writer]')), JSON.stringify(warns));
    } finally {
      console.warn = prevWarn;
      fx.cleanup();
    }
  });

  // --- D1/D2 twin-parity pins (2026-09-26 fix wave) --------------------------
  // The TS `yaml` parse is the REFERENCE dialect (1.2 core); the py twin
  // previously resolved 1.1 scalars (0_0→int 0, no/off→false) and forked
  // entries into the wrong queue file. These pin the TS side's verdicts so
  // the py test suite can assert byte-identical behavior per shape.

  it('D1: `enabled: no|off` parse as STRINGS (enabled) — entry lands unchanged in the telegram file', async () => {
    for (const word of ['no', 'off', 'No', 'OFF']) {
      const fx = makeDemuxFixture({
        registry: {
          '0': { '0': { name: 'Inbox' } },
          '-100111': { '29': 'Work' },
        },
        configYaml:
          'channels:\n' +
          '  telegram:\n' +
          `    enabled: ${word}\n` +
          '  pwa:\n' +
          '    default_conversation: 0_0\n',
      });
      try {
        const entry = await appendRouteEntry(fx.queuePath, {
          ...DEMUX_INPUT,
          chatId: -100111,
          threadId: 29,
        });
        assert.equal(entry.chat_id, -100111);
        assert.equal(entry.thread_id, 29);
        assert.equal(entry.fallback_from, undefined);
        const tg = readLines(fx.queuePath);
        assert.equal(tg.length, 1);
        assert.equal(rawLine(fx.pwaPath), '');
      } finally {
        fx.cleanup();
      }
    }
  });

  it('D1: unquoted `default_conversation: 0_0` stays a string — demotion lands in the pwa file', async () => {
    const fx = makeDemuxFixture({
      registry: {
        '0': { '0': { name: 'Inbox' } },
        '-100111': { '29': 'Work' },
      },
      configYaml:
        'channels:\n' +
        '  telegram:\n' +
        '    enabled: false\n' +
        '  pwa:\n' +
        '    default_conversation: 0_0\n',
    });
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: -100111,
        threadId: 29,
      });
      assert.equal(entry.chat_id, 0);
      assert.equal(entry.thread_id, 0);
      assert.equal(entry.fallback_from, '-100111_29');
      const pwa = readLines(fx.pwaPath);
      assert.equal(pwa.length, 1);
      assert.ok(
        rawLine(fx.pwaPath).endsWith('"fallback_from":"-100111_29"}'),
        rawLine(fx.pwaPath)
      );
      assert.equal(rawLine(fx.queuePath), '');
    } finally {
      fx.cleanup();
    }
  });

  it('D1: a bogus default_conversation refuses demotion (unchanged + warn)', async () => {
    const fx = makeDemuxFixture({
      registry: {
        '0': { '0': { name: 'Inbox' } },
        '-100111': { '29': 'Work' },
      },
      configYaml:
        'channels:\n' +
        '  telegram:\n' +
        '    enabled: false\n' +
        '  pwa:\n' +
        '    default_conversation: not_a_key\n',
    });
    const prevWarn = console.warn;
    const warns: string[] = [];
    console.warn = (msg?: unknown) => { warns.push(String(msg)); };
    try {
      const entry = await appendRouteEntry(fx.queuePath, {
        ...DEMUX_INPUT,
        chatId: -100111,
        threadId: 29,
      });
      assert.equal(entry.chat_id, -100111);
      assert.equal(entry.thread_id, 29);
      assert.equal(entry.fallback_from, undefined);
      assert.ok(rawLine(fx.queuePath) !== '');
      assert.equal(rawLine(fx.pwaPath), '');
      assert.ok(warns.some((w) => w.includes('[bridge-writer]')), JSON.stringify(warns));
    } finally {
      console.warn = prevWarn;
      fx.cleanup();
    }
  });

  it('D2: a caller-side fallback_from cannot appear on the wire (unrepresentable in the input)', async () => {
    const fx = makeDemuxFixture({ registry: { '0': { '5': { name: 'Inbox' } } } });
    try {
      const forged = {
        ...DEMUX_INPUT,
        chatId: 0,
        threadId: 5,
        fallbackFrom: '0_999',
        fallback_from: '0_999',
      } as unknown as Parameters<typeof appendRouteEntry>[1];
      const entry = await appendRouteEntry(fx.queuePath, forged);
      assert.equal(entry.fallback_from, undefined);
      const raw = rawLine(fx.pwaPath);
      assert.ok(raw !== '');
      assert.ok(!raw.includes('"fallback_from"'), raw);
    } finally {
      fx.cleanup();
    }
  });

  it('registerRouteQueueKick fires on EVERY append (either file), never throws the append', async () => {
    const fx = makeDemuxFixture({ registry: { '0': { '5': { name: 'Inbox' } } } });
    let fired = 0;
    registerRouteQueueKick(() => { fired += 1; });
    registerRouteQueueKick(() => { throw new Error('bad kick'); });
    try {
      await appendRouteEntry(fx.queuePath, { ...DEMUX_INPUT, chatId: 0, threadId: 5 });
      await appendRouteEntry(fx.queuePath, { ...DEMUX_INPUT, chatId: -100111, threadId: 29 });
      assert.equal(fired, 2);
    } finally {
      fx.cleanup();
    }
  });
});

describe('role-conditional command teachings (member-injection fix, 2026-11-23)', () => {
  const BASE = {
    taskId: 'vi-0123456789ab',
    requestText: 'plan dinner',
    reason: 'family ask',
    repoRoot: 'D:/repo',
    attachments: ['D:/f/a.m4a'],
  };
  const ROUTE_TASK_CMD = 'python "D:/repo/projects/voice-inbox/scripts/route_task.py" --task vi-0123456789ab --topic <chatId>_<threadId>';

  it('a MEMBER render teaches no pa command, no self-reroute, no transcribe script, and leaks no placeholder', () => {
    const text = buildTargetInjectionText({ ...BASE, role: 'member', tenantId: 't-1' });
    assert.equal(text.includes('--self-reroute'), false, text);
    assert.equal(text.includes('route_task.py'), false, text);
    assert.equal(text.includes('transcribe_voice'), false, text);
    assert.equal(text.includes('pa auth'), false, text);
    assert.equal(/\{repo\}|\{task_id\}/.test(text), false, text);
    assert.ok(text.includes("If something needs a sign-in, password or code you don't have, ask the person with the task input question action; never stall. "), text);
    assert.ok(text.includes("Answer the request where it is; this account's requests stay in its own inbox. "), text);
    assert.ok(text.includes('if a voice note needs transcribing and you can\'t, ask the person what it says. '), text);
  });

  it('an OPERATOR render still teaches self-reroute with the placeholders expanded', () => {
    for (const role of [undefined, 'operator' as const]) {
      const text = buildTargetInjectionText({ ...BASE, ...(role ? { role, tenantId: 't' } : {}) });
      assert.ok(text.includes(ROUTE_TASK_CMD), text);
      assert.ok(text.includes('pa auth request with the shape, pa auth wait'), text);
      assert.ok(text.includes('can be transcribed with transcribe_voice.py. '), text);
      assert.equal(/\{repo\}|\{task_id\}/.test(text), false, text);
    }
  });

  it('a repo path with replacement-pattern characters renders byte-exact (no $-pattern expansion, one pass)', () => {
    for (const repoRoot of ["C:/a$'b/c$`d", 'C:/x$&y', 'C:/p$$q', 'C:/w{task_id}x']) {
      const text = buildTargetInjectionText({ ...BASE, repoRoot });
      const expected = `python "${repoRoot}/projects/voice-inbox/scripts/route_task.py" --task vi-0123456789ab --topic <chatId>_<threadId>`;
      assert.ok(text.includes(expected), repoRoot);
      assert.equal(text.split(`python "${repoRoot}/projects/voice-inbox/scripts/task_telemetry.py"`).length - 1, 1, repoRoot);
    }
  });

  it('buildAttachmentsSegment: default and operator arms are HEAD bytes, member arm differs', () => {
    const op = buildAttachmentsSegment(['D:/x/a.png']);
    assert.equal(op, buildAttachmentsSegment(['D:/x/a.png'], 'operator'));
    assert.ok(op.endsWith('can be transcribed with transcribe_voice.py. '));
    const mem = buildAttachmentsSegment(['D:/x/a.png'], 'member');
    assert.equal(mem.includes('.py'), false);
    assert.equal(buildAttachmentsSegment([], 'member'), '');
  });
});
