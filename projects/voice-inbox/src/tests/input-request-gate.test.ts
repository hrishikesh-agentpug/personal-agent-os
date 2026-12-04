/**
 * WP-R1 (request-status wave, 2026-11-11): input requests move task state
 * through the gate. Three pins:
 *
 *  - R1-a: createInputRequest/answerInputRequest keep tasks.updated_at equal
 *    to the input_requests row's created_at / answered_at (stepping clock)
 *    and write exactly one paired event each.
 *  - R1-b: the raw "UPDATE tasks SET state =" write exists exactly ONCE in
 *    the whole non-test TS source (vi src top level + pa src + bot src),
 *    inside transitionTask - the ONE state writer.
 *  - R1-c: a caller may run createInputRequest/answerInputRequest inside its
 *    own db.transaction: rollback restores the prior state, commit applies
 *    it (pa's decision-card / auth broker / self-improver review call these
 *    inside their own transactions; this is the vi-side witness).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  answerInputRequest,
  createInputRequest,
  createTask,
  getInputRequest,
  getTask,
  listEvents,
  listInputRequests,
  openLedger,
  tenantIdForTelegramUser,
  transitionTask,
  upsertTenant,
} from '../ledger.js';

/** Repo root: dist/tests/<name>.js -> dist -> voice-inbox -> projects -> repo. */
const REPO_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..'
);

const TENANT = tenantIdForTelegramUser(111);
/** The exact valid `text` input shape ledger.test.ts uses. */
const TEXT_INPUT = { kind: 'text', prompt: 'Q?', params: {} } as const;

interface LedgerFixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  cleanup: () => void;
}

/** The temp-ledger setup src/tests/ledger.test.ts uses (rule 5: nothing
 * under the real PA_HOME - a temp ledger file in a temp dir). */
function makeLedger(): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-input-gate-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
  return {
    db,
    dir,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Seed a task and move it received -> running with task.progress
 * (received -> running is a legal direct move per TASK_TRANSITIONS). */
function seedRunningTask(f: LedgerFixture): string {
  const taskId = createTask(f.db, TENANT, {
    source: 'text',
    requestText: 'please summarize the report',
  }).task_id;
  transitionTask(f.db, TENANT, taskId, 'running', { eventKind: 'task.progress' });
  return taskId;
}

/** Every non-test .ts file: vi src TOP LEVEL, pa src recursive, bot src
 * recursive, excluding src/tests trees (brief R1-b). */
function collectSourceFiles(): string[] {
  const out: string[] = [];
  const viSrc = join(REPO_ROOT, 'projects', 'voice-inbox', 'src');
  for (const entry of readdirSync(viSrc, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(join(viSrc, entry.name));
    }
  }
  walkSources(join(REPO_ROOT, 'pa', 'src'), out);
  // projects/telegram-bot was excised from the tree; scan it only where it still exists.
  const botSrc = join(REPO_ROOT, 'projects', 'telegram-bot', 'src');
  if (existsSync(botSrc)) walkSources(botSrc, out);
  return out;
}

function walkSources(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'tests') continue;
      walkSources(join(dir, entry.name), out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(join(dir, entry.name));
    }
  }
}

function countEvents(f: LedgerFixture, taskId: string, kind: string): number {
  return listEvents(f.db, TENANT, taskId).filter((e) => e.kind === kind).length;
}

describe('input requests move state through the gate (WP-R1)', () => {
  it('R1-a: input requests keep one timestamp (stepping clock)', () => {
    const f = makeLedger();
    try {
      const taskId = seedRunningTask(f);
      const eventsBefore = listEvents(f.db, TENANT, taskId).length;

      const RealDate = Date;
      let tick = 0;
      const nextTick = (): number => {
        tick += 1;
        return tick;
      };
      class SteppingDate extends RealDate {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        constructor(...args: any[]) {
          // nowIso() only uses new Date() with no args; any other arity passes
          // its first argument through unchanged.
          super(args.length === 0 ? RealDate.now() + nextTick() : (args[0] as number));
        }
        static now(): number {
          return RealDate.now() + nextTick();
        }
      }

      let created: ReturnType<typeof createInputRequest>;
      globalThis.Date = SteppingDate as unknown as typeof RealDate;
      try {
        created = createInputRequest(f.db, TENANT, taskId, TEXT_INPUT);
      } finally {
        globalThis.Date = RealDate;
      }

      assert.equal(created.task.updated_at, created.request.created_at);
      assert.equal(created.task.state, 'awaiting_input');
      const needed = listEvents(f.db, TENANT, taskId).filter((e) => e.kind === 'task.input_needed');
      assert.equal(
        needed.length,
        1,
        `expected exactly one new task.input_needed event, got ${needed.length} (had ${eventsBefore} events before)`
      );
      assert.deepEqual(JSON.parse(needed[0].payload_json), {
        request_id: created.request.request_id,
        kind: 'text',
      });

      const answered = answerInputRequest(f.db, TENANT, taskId, created.request.request_id, {
        answerPointer: 'answers/x',
      });
      assert.equal(answered.task.updated_at, answered.request.answered_at);
      assert.equal(answered.task.state, 'running');
      const received = listEvents(f.db, TENANT, taskId).filter((e) => e.kind === 'task.input_received');
      assert.equal(received.length, 1);
      assert.deepEqual(JSON.parse(received[0].payload_json), {
        request_id: created.request.request_id,
        kind: 'text',
      });
      void eventsBefore;
    } finally {
      f.cleanup();
    }
  });

  it('R1-b: one state writer - the raw UPDATE tasks SET state exists exactly once, inside transitionTask', () => {
    const files = collectSourceFiles();
    assert.ok(files.length > 100, `source scan found only ${files.length} files - scan is broken`);
    const ledgerPath = join(REPO_ROOT, 'projects', 'voice-inbox', 'src', 'ledger.ts');
    assert.ok(files.includes(ledgerPath), 'scan must include vi ledger.ts');

    const matches: Array<{ file: string; index: number }> = [];
    const re = /UPDATE\s+tasks\s+SET\s+state\s*=/g;
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        matches.push({ file, index: m.index });
        re.lastIndex = m.index + 1;
      }
    }

    assert.equal(
      matches.length,
      1,
      `expected exactly one raw task-state writer, found ${matches.length}: ${matches
        .map((x) => x.file)
        .join(', ')}`
    );
    assert.equal(matches[0].file, ledgerPath);

    const ledgerText = readFileSync(ledgerPath, 'utf8');
    const fnStart = ledgerText.indexOf('export function transitionTask(');
    assert.ok(fnStart >= 0, 'transitionTask not found in ledger.ts');
    const nextExport = ledgerText.indexOf('\nexport function ', fnStart + 1);
    assert.ok(nextExport > fnStart, 'no export function follows transitionTask');
    assert.ok(
      matches[0].index > fnStart && matches[0].index < nextExport,
      `the one raw writer sits outside transitionTask (index ${matches[0].index}, fn ${fnStart}, next export ${nextExport})`
    );
  });

  it('R1-c: nesting inside a caller transaction', () => {
    const f = makeLedger();
    try {
      const taskId = seedRunningTask(f);
      const eventsBefore = listEvents(f.db, TENANT, taskId).length;

      assert.throws(
        () =>
          f.db.transaction(() => {
            createInputRequest(f.db, TENANT, taskId, TEXT_INPUT);
            throw new Error('outer rollback');
          })(),
        /outer rollback/
      );
      assert.equal(getTask(f.db, TENANT, taskId)?.state, 'running');
      assert.equal(
        listInputRequests(f.db, TENANT, taskId).length,
        0,
        'rollback must leave zero input_requests rows'
      );
      assert.equal(listEvents(f.db, TENANT, taskId).length, eventsBefore);

      const created = f.db.transaction(() =>
        createInputRequest(f.db, TENANT, taskId, TEXT_INPUT)
      )();
      assert.equal(getTask(f.db, TENANT, taskId)?.state, 'awaiting_input');
      const pending = listInputRequests(f.db, TENANT, taskId).filter((r) => r.status === 'pending');
      assert.equal(pending.length, 1);
      assert.equal(pending[0].request_id, created.request.request_id);
      assert.equal(countEvents(f, taskId, 'task.input_needed'), 1);

      assert.throws(
        () =>
          f.db.transaction(() => {
            answerInputRequest(f.db, TENANT, taskId, created.request.request_id, {
              answerPointer: 'answers/y',
            });
            throw new Error('outer rollback');
          })(),
        /outer rollback/
      );
      assert.equal(getTask(f.db, TENANT, taskId)?.state, 'awaiting_input');
      assert.equal(getInputRequest(f.db, TENANT, taskId, created.request.request_id)?.status, 'pending');
      assert.equal(countEvents(f, taskId, 'task.input_received'), 0);
    } finally {
      f.cleanup();
    }
  });
});
