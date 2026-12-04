/**
 * The generated task-state chart (request-status wave 1, WP-05): the committed
 * docs/voice-inbox-task-states.md matches the render from the ledger's own
 * spec, every edge and only those edges appear, and every state word and
 * condition name is shown. task-chart.js is reached through a run-time dynamic
 * import so this file compiles before the module exists (noEmitOnError).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TASK_CONDITIONAL_TRANSITIONS,
  TASK_STATE_LABELS,
  TASK_STATES,
  TASK_TRANSITIONS,
  type TaskState,
} from '../ledger.js';

const spec = '../task-chart.js';
const chart = (await import(spec)) as {
  renderTaskStateChart: () => string;
  TASK_CHART_DOC_PATH: string;
};

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const REPO_ROOT = join(PKG_ROOT, '..', '..'); // C:/example repo

describe('task-state chart', () => {
  it('C1: the committed chart is current', () => {
    const committed = readFileSync(join(REPO_ROOT, chart.TASK_CHART_DOC_PATH), 'utf8').replace(
      /\r\n/g,
      '\n'
    );
    assert.equal(
      committed,
      chart.renderTaskStateChart(),
      'docs/voice-inbox-task-states.md is stale: run "npm run build && node scripts/gen_task_chart.mjs" in projects/voice-inbox and commit the doc'
    );
  });

  it('C2: every edge and only those', () => {
    const text = chart.renderTaskStateChart();
    const edges = new Set<string>();
    for (const match of text.matchAll(/^    (\w+) --> (\w+) : /gm)) {
      edges.add(`${match[1]} --> ${match[2]}`);
    }
    const expected = new Set<string>();
    for (const from of TASK_STATES) {
      for (const to of TASK_TRANSITIONS[from]) expected.add(`${from} --> ${to}`);
    }
    for (const condition of Object.keys(TASK_CONDITIONAL_TRANSITIONS)) {
      const edge = TASK_CONDITIONAL_TRANSITIONS[condition as keyof typeof TASK_CONDITIONAL_TRANSITIONS];
      expected.add(`${edge.from} --> ${edge.to}`);
    }
    assert.deepEqual([...edges].sort(), [...expected].sort());
  });

  it('C3: every state word and condition is shown', () => {
    const text = chart.renderTaskStateChart();
    for (const state of TASK_STATES) {
      assert.ok(
        text.includes(`    ${state} : ${TASK_STATE_LABELS[state as TaskState]}`),
        `state line missing for ${state}`
      );
    }
    for (const condition of Object.keys(TASK_CONDITIONAL_TRANSITIONS)) {
      assert.ok(
        text.split('\n').some((line) => line.startsWith('- `') && line.includes(`\`${condition}\``)),
        `legend line missing for condition ${condition}`
      );
    }
  });
});
