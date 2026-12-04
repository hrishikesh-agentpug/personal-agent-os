/**
 * A refused --glance close must say WHY (2026-12-01, incident vi-a22d5deef5eb).
 *
 * `runLedgerScript` piped the ledger scripts' stderr and threw it away, so the
 * follow-up engine could only retry blindly with a shorter text — and the cut
 * copy became the operator's answer. `runLedgerScriptDetailed` keeps the
 * stderr tail (capped) and `runGlanceClose` logs the refusal reason with the
 * task id. Proven here against a tiny failing script, so the check can fail
 * on a wire that drops stderr again.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  STDERR_TAIL_CHARS, runGlanceClose, runLedgerScript, runLedgerScriptDetailed, stderrLine,
} from '../followup-wiring.js';
import type { FollowupLog } from '../followup-engine.js';

const ROOTS: string[] = [];

/** A throwaway repo root whose task_complete.py is the given source. */
function fakeRepo(scriptSource: string): string {
  const root = mkdtempSync(join(tmpdir(), 'vi-glance-log-'));
  ROOTS.push(root);
  const scripts = join(root, 'projects', 'voice-inbox', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'task_complete.py'), scriptSource, 'utf8');
  return root;
}

type LogLine = { level: string; line: string; detail?: Record<string, unknown> };

function recorder(): { log: FollowupLog; lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    log: (level, line, detail) => { lines.push({ level, line, ...(detail !== undefined ? { detail } : {}) }); },
  };
}

after(() => {
  for (const root of ROOTS) rmSync(root, { recursive: true, force: true });
});

describe('glance close refusal is logged', () => {
  it('a failing script\'s stderr reaches the warn log with the task id', async () => {
    const root = fakeRepo([
      'import sys',
      'sys.stderr.write("--summary claims a link was provided but carries no link: re-run with a real plain-language summary\\n")',
      'sys.exit(2)',
      '',
    ].join('\n'));
    const rec = recorder();
    const ok = await runGlanceClose({
      repoRoot: root, taskId: 'vi-aaaaaaaaaaaa', summary: 'The card sent a link.', short: 'The card sent a link.',
      log: rec.log,
    });
    assert.equal(ok, false, 'a refused close is false');
    const warn = rec.lines.filter((l) => l.level === 'warn');
    assert.equal(warn.length, 1, JSON.stringify(rec.lines));
    assert.match(warn[0].line, /^glance close refused: --summary claims a link was provided but carries no link/);
    assert.deepEqual(warn[0].detail, { task_id: 'vi-aaaaaaaaaaaa' }, 'the reason names its task');
  });

  it('a successful close logs nothing', async () => {
    const root = fakeRepo('print("{}")\n');
    const rec = recorder();
    const ok = await runGlanceClose({
      repoRoot: root, taskId: 'vi-bbbbbbbbbbbb', summary: 'It is on step three.', short: 'On step three.', log: rec.log,
    });
    assert.equal(ok, true);
    assert.deepEqual(rec.lines, []);
  });

  it('the stderr tail is capped and keeps its END (the refusal is last)', async () => {
    const root = fakeRepo([
      'import sys',
      'sys.stderr.write("HEAD-MARKER " + ("x" * 9000) + " TAIL-MARKER\\n")',
      'sys.exit(2)',
      '',
    ].join('\n'));
    const res = await runLedgerScriptDetailed(root, 'task_complete.py', ['--task', 'vi-cccccccccccc']);
    assert.equal(res.code, 2);
    assert.equal(res.stderr.length, STDERR_TAIL_CHARS, 'exactly the cap');
    assert.ok(res.stderr.includes('TAIL-MARKER'), 'the reason (at the end) survives');
    assert.ok(!res.stderr.includes('HEAD-MARKER'), 'the old head is dropped');
  });

  it('runLedgerScript keeps its exit-code-only signature', async () => {
    const root = fakeRepo('import sys\nsys.exit(3)\n');
    assert.equal(await runLedgerScript(root, 'task_complete.py', ['--task', 'vi-dddddddddddd']), 3);
  });

  it('stderrLine flattens a multi-line refusal and never logs an empty tail', () => {
    assert.equal(stderrLine('refused: a\n\n  b  \n'), 'refused: a | b');
    assert.equal(stderrLine('   \n'), '(no stderr)');
  });

  it('a spawn error is a failed close, logged rather than silent', async () => {
    const root = fakeRepo('');
    const rec = recorder();
    const ok = await runGlanceClose({
      repoRoot: join(root, 'missing-repo'), taskId: 'vi-eeeeeeeeeeee', summary: 'x', short: 'x', log: rec.log,
    });
    assert.equal(ok, false);
    assert.equal(rec.lines.length, 1);
    assert.match(rec.lines[0].line, /^glance close refused: /);
  });
});
