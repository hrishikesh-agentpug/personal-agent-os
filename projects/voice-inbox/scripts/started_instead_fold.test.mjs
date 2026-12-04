import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'public', 'app.js'), 'utf8');

function extract(name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'function ' + name + ' missing from public/app.js');
  const open = src.indexOf('{', src.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('unbalanced braces');
}

const foldStartedInstead = new Function(extract('foldStartedInstead') + '\nreturn foldStartedInstead;')();

// Real API event shape (src/routes.ts publicEvent): { event_id, ref_id, kind, summary, payload, ts }.
const ev = (event_id, task_id, ref_id, kind, summary, payload, ts) => ({ event_id, task_id, ref_id, kind, summary, payload, ts });

const root = {
  task_id: 'vi-70cb24730933', state: 'cancelled',
  events: [ev(150, 'vi-70cb24730933', 's-root-cancel', 'task.cancelled', null, { by: 'operator' }, '2026-11-24T00:10:00.000Z')],
};
const copy = {
  task_id: 'vi-cc7f1a2f4dad', state: 'cancelled',
  events: [
    ev(172, 'vi-cc7f1a2f4dad', 's-7f2a63daeec3', 'task.received', null, { source: 'text', chars: 64 }, '2026-11-24T00:14:01.149Z'),
    ev(173, 'vi-cc7f1a2f4dad', 's-64ad3623b3ef', 'task.routed', null, { routed_to: '0_0', continues: 'vi-70cb24730933', conversation_id: 'vi-70cb24730933', steer: 'auto', steer_outcome: 'queued' }, '2026-11-24T00:14:02.234Z'),
    ev(174, 'vi-cc7f1a2f4dad', 's-69ee04b80658', 'task.progress', 'Waiting for the current task — next up', { steer_outcome: 'queued' }, '2026-11-24T00:14:03.205Z'),
    ev(176, 'vi-cc7f1a2f4dad', 's-27825b6d7d25', 'task.cancelled', 'Answered together with the newer message', { by: 'operator', started_instead_as: 'vi-567e159d3a1f' }, '2026-11-24T00:14:05.503Z'),
  ],
};
const repl = {
  task_id: 'vi-567e159d3a1f', state: 'running',
  events: [
    ev(175, 'vi-567e159d3a1f', 's-1b90ac22617c', 'task.received', null, { source: 'text', chars: 64 }, '2026-11-24T00:14:05.502Z'),
    ev(177, 'vi-567e159d3a1f', 's-1238a209c391', 'task.routed', null, { routed_to: '0_0', supersede_unified_from: 'vi-cc7f1a2f4dad', steer: 'interrupt', steer_outcome: 'queued' }, '2026-11-24T00:14:05.660Z'),
    ev(178, 'vi-567e159d3a1f', 's-edbe94da03ef', 'task.progress', 'Took over from your earlier message', { steer_outcome: 'redirected' }, '2026-11-24T00:14:06.245Z'),
  ],
};

test('folds the cancelled waiting copy into its replacement', () => {
  const conv = { tasks: [root, copy, repl], task_count: 3 };
  const out = foldStartedInstead(conv);
  assert.deepEqual(out.tasks.map((t) => t.task_id), ['vi-70cb24730933', 'vi-567e159d3a1f']);
  assert.equal(out.task_count, 2);
  assert.equal(conv.tasks.length, 3);
});

test('keeps the copy when the replacement is absent', () => {
  const conv = { tasks: [root, copy], task_count: 2 };
  assert.equal(foldStartedInstead(conv), conv);
});

test('superseded_by alone does not fold', () => {
  const sup = { task_id: 'vi-aaaaaaaaaaaa', state: 'cancelled', events: [ev(300, 'vi-aaaaaaaaaaaa', 's-sup', 'task.cancelled', 'Superseded', { superseded_by: 'vi-567e159d3a1f' }, '2026-11-24T00:00:00.000Z')] };
  const conv = { tasks: [sup, repl], task_count: 2 };
  assert.equal(foldStartedInstead(conv), conv);
});
