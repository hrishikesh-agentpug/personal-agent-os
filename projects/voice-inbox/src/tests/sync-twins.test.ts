/**
 * Twin-sync tests (AI-201 WP-F, 2026-09-06; extended AI-220 WP-A,
 * 2026-09-10): the app carries hand-duplicated shared texts that no build
 * step reconciles —
 *
 *   1. the timeline fallback strings, owned by src/contracts.ts
 *      `EVENT_FALLBACK` and duplicated verbatim in public/app.js (the PWA has
 *      no build step, so the client carries the one allowed copy);
 *   2. the target-topic injection text, which exists in TWO codebases by
 *      design: `buildTargetInjectionText` (src/bridge-writer.ts, API reroute)
 *      and `TARGET_INJECTION_TEMPLATE` (scripts/route_task.py, worker
 *      decisions);
 *   3. the answer-pointer sentence (auth broker Phase A, §3.7(b)):
 *      `buildAnswerPointerText` (src/bridge-writer.ts) and the pointer line
 *      inside `task_input.py`'s `cmd_check` (python owner, unchanged).
 *   4. the shell version: `SHELL_VERSION` in public/app.js must equal the
 *      version inside `SHELL_CACHE` in public/sw.js — the SSE stale-shell
 *      handshake (vi-7790f35108f8) compares the declared client version
 *      against the on-disk cache name, so a drift misjudges every client.
 *   5. the thread status words: `THREAD_STATUS_TEXT` in public/app.js must equal
 *      `THREAD_STATUS_WORDS` in src/thread-status.ts (thread lifecycle, 2026-09-17).
 *   6. the F1 briefing-head presence predicate: `carries_own_briefing_head`
 *      (scripts/route_task.py) and the two TS `carriesOwnBriefingHead` copies
 *      (pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts ×2 gates,
 *      pa/src/lib/route-queue-drain.ts released-steer arm) must agree on the
 *      head-shape contract — id-escape class, the turn-count tail with its
 *      trailing newline, unanchored (WP4, 2026-10-19).
 *
 * Extraction mirrors the python precedent in tests/test_worker_scripts.py,
 * which byte-syncs its copies against src/ledger.ts. Editing one side of
 * any pair without the other fails here — extend the interpolation map in
 * the second test if the TS expression list grows.
 *
 * A shared text segment must go in as a `${}` interpolation INSIDE the
 * backtick literal — never as a `+`-joined call sitting outside the
 * backticks (AI-conversation-context §1.4, 2026-09-10). The extraction
 * regex below (`` `((?:[^`\\]|\\.)*)`|\$\{([^}]+)\}` ``) only matches
 * backtick literals and `${}` interpolations; a bare `someCall(x) +` between
 * backticks matches neither alternative and is silently skipped, so the two
 * languages could diverge with a green pin.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_FALLBACK, TASK_EVENT_KINDS, NOTIF_BODY_MAX } from '../contracts.js';
import {
  buildAttachmentsSegment,
  buildAnswerPointerText,
  buildDeviceSegment,
  buildLeanEntryText,
  buildTargetInjectionText,
  injectionSlotsForRole,
  MEMBER_WORK_CONTRACT,
  memberRequesterFrame,
} from '../bridge-writer.js';
import { TASK_STATES, TASK_TRANSITIONS, VOICE_TRANSCRIBING_PLACEHOLDER } from '../ledger.js';
import * as ledgerModule from '../ledger.js';
import { THREAD_STATUS_TOKENS, THREAD_STATUS_WORDS } from '../thread-status.js';
import { lookupLine, steerRequestPointer } from '../conversation-briefing.js';
import { STATUS_CHASE_PHRASES } from '../status-chase.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

// CRLF-tolerant: this repo's blobs are LF, but a Windows checkout materialises
// them with CRLF line endings (autocrlf), and every extraction below assumes
// LF (`)\n`, `\n)\n`, `print(f"..."\n`, indexOf('\n}\n')). On a CRLF tree ten
// twins red with "not found" although their bytes are equal. Normalising here
// fixes the READ side only: both sides of every compare go through the same
// normalisation, so byte-equality keeps its exact meaning.
function readSource(relativePath: string): string {
  return readFileSync(join(PKG_ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

describe('sync twins: hand-duplicated shared text stays byte-equal', () => {
  it('public/app.js EVENT_FALLBACK copy byte-equals the src/contracts.ts map', () => {
    const contractsSource = readSource(join('src', 'contracts.ts'));
    const appSource = readSource(join('public', 'app.js'));

    const tsBody = /export const EVENT_FALLBACK: Record<TaskEventKind, string> = \{([\s\S]*?)\};/.exec(
      contractsSource
    )?.[1];
    const clientBody = /\nconst EVENT_FALLBACK = \{([\s\S]*?)\};/.exec(appSource)?.[1];
    assert.ok(tsBody, 'EVENT_FALLBACK literal not found in src/contracts.ts');
    assert.ok(clientBody, 'EVENT_FALLBACK literal not found in public/app.js');

    // The two copies must be byte-identical, not merely semantically equal:
    // a wording drift in one timeline fallback would silently change what the
    // operator reads depending on which copy renders.
    assert.equal(clientBody, tsBody, 'public/app.js EVENT_FALLBACK drifted from src/contracts.ts');

    // And the map stays complete against the live vocabulary.
    assert.equal(Object.keys(EVENT_FALLBACK).length, TASK_EVENT_KINDS.length);
    for (const kind of TASK_EVENT_KINDS) {
      assert.ok(
        EVENT_FALLBACK[kind].length > 0,
        `EVENT_FALLBACK[${kind}] must stay a non-empty fallback string`
      );
    }
  });

  it('FEEDBACK_TURN_CONTRACT + the shape word-list are twin-equal (feedback-turn contract, 2026-10-25)', () => {
    // The feedback turn's diagnose-only contract exists in BOTH twins
    // (route_task.py's drain and bridge-writer.ts's API reroute path); a
    // wording edit on one side silently diverges what a worker is told
    // depending on which path routed the task. Same for the unmarked
    // feedback shape detector's system-word list.
    const pySource = readSource(join('scripts', 'route_task.py'));
    const tsSource = readSource(join('src', 'bridge-writer.ts'));

    const pyContractBlock = /FEEDBACK_TURN_CONTRACT = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyContractBlock, 'FEEDBACK_TURN_CONTRACT not found in scripts/route_task.py');
    const pyContract = [...pyContractBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => m[1].replace(/\\(.)/g, '$1')).join('');
    const tsContractBlock = /FEEDBACK_TURN_CONTRACT = \(([\s\S]*?)\n\)/.exec(tsSource)?.[1];
    assert.ok(tsContractBlock, 'FEEDBACK_TURN_CONTRACT not found in src/bridge-writer.ts');
    const tsContract = [...tsContractBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => m[1].replace(/\\(.)/g, '$1')).join('');
    assert.ok(pyContract.length > 0 && tsContract.length > 0, 'no literals parsed from a contract copy');
    assert.equal(tsContract, pyContract, 'FEEDBACK_TURN_CONTRACT drifted between TS and python — edit BOTH twins in one commit');
    // The contract ends in exactly ONE trailing space (the slot renders it
    // verbatim, never with an appended separator).
    assert.ok(pyContract.endsWith('. '), 'python contract must end in one trailing space');
    assert.ok(!pyContract.endsWith('.  '), 'python contract must not end in a double space');

    const pyWordsBlock = /FEEDBACK_SHAPE_SYSTEM_WORDS = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyWordsBlock, 'FEEDBACK_SHAPE_SYSTEM_WORDS not found in scripts/route_task.py');
    const pyWords = [...pyWordsBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    const tsWordsBlock = /FEEDBACK_SHAPE_SYSTEM_WORDS = \[([\s\S]*?)\];/.exec(tsSource)?.[1];
    assert.ok(tsWordsBlock, 'FEEDBACK_SHAPE_SYSTEM_WORDS not found in src/bridge-writer.ts');
    const tsWords = [...tsWordsBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    assert.ok(pyWords.length > 0, 'no words parsed from the python list');
    assert.deepEqual(tsWords, pyWords, 'feedback shape system words drifted — edit BOTH twins in one commit');

    // ORIGINAL_WORK_CONTRACT / WORK_CONTRACT: the default work-contract slot
    // text, also an input to the feedback headroom math on BOTH sides — a
    // drift changes the clamp arithmetic between twins, not just bytes.
    const pyOrigBlock = /ORIGINAL_WORK_CONTRACT = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyOrigBlock, 'ORIGINAL_WORK_CONTRACT not found in scripts/route_task.py');
    const pyOrig = [...pyOrigBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => m[1].replace(/\\(.)/g, '$1')).join('');
    const tsOrig = /export const WORK_CONTRACT = `([^`]*)`;/.exec(tsSource)?.[1];
    assert.ok(tsOrig, 'WORK_CONTRACT not found in src/bridge-writer.ts');
    assert.equal(tsOrig, pyOrig, 'WORK_CONTRACT drifted from route_task.py ORIGINAL_WORK_CONTRACT — edit BOTH twins in one commit');
  });

  it('FORK_TURN_CONTRACT is twin-equal (conversation forks, 2026-12-07)', () => {
    // The fork turn's shared-history work order exists in BOTH twins
    // (route_task.py's drain and bridge-writer.ts's API reroute path); a
    // wording edit on one side silently diverges what a worker is told
    // depending on which path routed the task. Same extraction recipe as the
    // FEEDBACK_TURN_CONTRACT sibling above — only the constant's name differs.
    const pySource = readSource(join('scripts', 'route_task.py'));
    const tsSource = readSource(join('src', 'bridge-writer.ts'));

    const pyContractBlock = /FORK_TURN_CONTRACT = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyContractBlock, 'FORK_TURN_CONTRACT not found in scripts/route_task.py');
    const pyContract = [...pyContractBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => m[1].replace(/\\(.)/g, '$1')).join('');
    const tsContractBlock = /FORK_TURN_CONTRACT = \(([\s\S]*?)\n\)/.exec(tsSource)?.[1];
    assert.ok(tsContractBlock, 'FORK_TURN_CONTRACT not found in src/bridge-writer.ts');
    const tsContract = [...tsContractBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => m[1].replace(/\\(.)/g, '$1')).join('');
    assert.ok(pyContract.length > 0 && tsContract.length > 0, 'no literals parsed from a contract copy');
    assert.equal(tsContract, pyContract, 'FORK_TURN_CONTRACT drifted between TS and python — edit BOTH twins in one commit');
    // The contract ends in exactly ONE trailing space (the slot renders it
    // verbatim, never with an appended separator).
    assert.ok(pyContract.endsWith('. '), 'python contract must end in one trailing space');
    assert.ok(!pyContract.endsWith('.  '), 'python contract must not end in a double space');
  });

  it('STATUS_CHASE_PHRASES is list-equal to route_task.py\'s tuple (WP-3 chase detector, 2026-10-15)', () => {
    // One pinned chase phrase list, two twins: scripts/route_task.py (python
    // tuple) and src/status-chase.ts (TS array). Exact ORDER-INSENSITIVE
    // list equality — extendable only by editing BOTH twins in one commit.
    const pySource = readSource(join('scripts', 'route_task.py'));
    const pyParenBody = /STATUS_CHASE_PHRASES = \(([\s\S]*?)\n\)\n/.exec(pySource)?.[1];
    assert.ok(pyParenBody, 'STATUS_CHASE_PHRASES tuple not found in scripts/route_task.py');
    const pyPhrases: string[] = [];
    for (const match of pyParenBody.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      pyPhrases.push(match[1].replace(/\\(.)/g, '$1'));
    }
    assert.ok(pyPhrases.length > 0, 'no phrases parsed from the python tuple');
    assert.equal(
      [...pyPhrases].sort().join('\n'),
      [...STATUS_CHASE_PHRASES].sort().join('\n'),
      'STATUS_CHASE_PHRASES drifted between route_task.py and src/status-chase.ts — edit BOTH twins in one commit'
    );
  });

  it('glance.ts chase copy is list-equal to the pinned twins (brief 01-glance-core, 2026-10-31)', () => {
    // pa cannot import from projects/voice-inbox (package boundary), so
    // pa/src/lib/model-router/glance.ts carries its own copy of the chase
    // vocabulary (Addendum 2 §4). THREE pinned copies now: the python tuple,
    // the TS twin above, and pa's copy — extendable only by editing all three
    // in one commit. pa's list is regex-extracted from its source so this test
    // needs no pa import.
    const paSource = readSource(join('..', '..', 'pa', 'src', 'lib', 'model-router', 'glance.ts'));
    const paBody = /const STATUS_CHASE_PHRASES = \[([\s\S]*?)\];/.exec(paSource)?.[1];
    assert.ok(paBody, 'STATUS_CHASE_PHRASES array not found in pa/src/lib/model-router/glance.ts');
    const paPhrases: string[] = [];
    for (const match of paBody.matchAll(/'((?:[^'\\]|\\.)*)'/g)) {
      paPhrases.push(match[1].replace(/\\(.)/g, '$1'));
    }
    assert.ok(paPhrases.length > 0, 'no phrases parsed from the pa copy');
    assert.equal(
      [...paPhrases].sort().join('\n'),
      [...STATUS_CHASE_PHRASES].sort().join('\n'),
      'STATUS_CHASE_PHRASES drifted between status-chase.ts and pa glance.ts — edit ALL THREE copies in one commit'
    );
  });

  it('carriesOwnBriefingHead head-shape contract is twin-equal across route_task.py + fallback + drain (WP4, 2026-10-19)', () => {
    // The F1 gate's presence predicate exists as THREE hand-copies: python
    // `carries_own_briefing_head` (route_task.py, the composed-entry refusal
    // gate) and TS `carriesOwnBriefingHead` in pa's voice-inbox-fallback.ts
    // (both re-dispatch gates) and route-queue-drain.ts (released-steer arm).
    // They were convention-pinned only ("move all three together" docstrings)
    // until this test: a one-sided edit of ANY copy now fails HERE. Pinned
    // contract pieces, per copy:
    //   - head prefix  `Conversation so far (`  (escaped `\(` in the regex),
    //   - the conversation id passed through an ESCAPE (python re.escape /
    //     TS replace class) — a metacharacter id must never break the scan,
    //   - the turn-count tail `\): \d+ earlier turn\(s\), oldest first\.\n`
    //     INCLUDING its trailing newline (a wrong shape or a missing newline
    //     is treated as absent — the WP3 spoof rule),
    //   - UNANCHORED: `.search(` / `.test(` over the whole text, no `^`
    //     (the producer renders the block INLINE after the request).
    const pySource = readSource(join('scripts', 'route_task.py'));
    const pyStart = pySource.indexOf('def carries_own_briefing_head(');
    assert.ok(pyStart >= 0, 'carries_own_briefing_head not found in scripts/route_task.py');
    const pyEnd = pySource.indexOf('\ndef ', pyStart + 1);
    const pyBody = pySource.slice(pyStart, pyEnd > 0 ? pyEnd : undefined);
    const pyLiterals = [...pyBody.matchAll(/r"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    assert.ok(pyLiterals.length === 2, `expected the two pattern literals in route_task.py, got ${pyLiterals.length}`);
    const [pyHead, pyTail] = pyLiterals;

    function sliceTsPredicate(relativePath: string): { tail: string; escapeExpr: string } {
      const source = readSource(relativePath);
      const body =
        /function carriesOwnBriefingHead\(entryText: string, conversationId: string\): boolean \{([\s\S]*?)\n\}/.exec(
          source
        )?.[1];
      assert.ok(body, `carriesOwnBriefingHead not found in ${relativePath}`);
      const headConst = /const CONVERSATION_SO_FAR_HEAD = '([^']*)';/.exec(source)?.[1];
      assert.ok(headConst, `CONVERSATION_SO_FAR_HEAD not found in ${relativePath}`);
      assert.equal(headConst, 'Conversation so far (', `head prefix drifted in ${relativePath}`);
      const tailMatch = /\$\{escape\(CONVERSATION_SO_FAR_HEAD\)\}\$\{escape\(conversationId\)\}([^`]*)`/.exec(body);
      assert.ok(tailMatch, `regex template not found in ${relativePath}`);
      const escapeExpr = /=> (s\.replace\([^;]*\));/.exec(body)?.[1];
      assert.ok(escapeExpr, `id-escape expression not found in ${relativePath}`);
      assert.ok(escapeExpr.includes('\\$&'), `escape must replace with the escaped match in ${relativePath}`);
      assert.ok(body.includes('${escape(conversationId)}'), `conversation id must ride the escape in ${relativePath}`);
      assert.ok(body.includes('.test(entryText)'), `predicate must be an unanchored .test in ${relativePath}`);
      // TS source `\\)` is regex-source `\)` — unescape for the cross-language compare.
      return { tail: tailMatch[1].replace(/\\\\/g, '\\'), escapeExpr };
    }

    const fallback = sliceTsPredicate(
      join('..', '..', 'pa', 'src', 'lib', 'maintenance', 'jobs', 'voice-inbox-fallback.ts')
    );
    const drain = sliceTsPredicate(join('..', '..', 'pa', 'src', 'lib', 'route-queue-drain.ts'));

    // The exact expected regex source of the tail — the WP3 spoof contract's
    // shape, spelled out so a shape edit fails on the exact-string assert, not
    // merely on the twin compare.
    const EXPECTED_TAIL = '\\): \\d+ earlier turn\\(s\\), oldest first\\.\\n';
    assert.equal(pyTail, EXPECTED_TAIL, 'route_task.py turn-count tail drifted from the pinned head shape');
    assert.equal(pyHead, 'Conversation so far \\(', 'route_task.py head prefix drifted');
    assert.equal(fallback.tail, EXPECTED_TAIL, 'voice-inbox-fallback.ts tail drifted — edit ALL THREE copies in one commit');
    assert.equal(drain.tail, EXPECTED_TAIL, 'route-queue-drain.ts tail drifted — edit ALL THREE copies in one commit');
    assert.equal(
      fallback.escapeExpr,
      drain.escapeExpr,
      'the two TS id-escape classes drifted — edit ALL THREE copies in one commit'
    );
    assert.ok(pyBody.includes('re.escape(conversation_id)'), 'python id must ride re.escape');
    // Unanchored on the python side, and never a start/end anchor in any copy.
    assert.ok(pyBody.includes('pattern.search(text)'), 'python predicate must stay an unanchored .search');
    for (const piece of [pyHead, pyTail, fallback.tail, drain.tail]) {
      assert.ok(!piece.includes('^') && !piece.includes('$'), `anchor crept into the head shape: ${piece}`);
    }
  });

  it('route_task.py TARGET_INJECTION_TEMPLATE renders byte-equal to buildTargetInjectionText', () => {
    // --- python side: join the template's double-quoted literals in order ----
    const pySource = readSource(join('scripts', 'route_task.py'));
    const pyParenBody = /TARGET_INJECTION_TEMPLATE = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyParenBody, 'TARGET_INJECTION_TEMPLATE block not found in scripts/route_task.py');

    const pyLiterals: string[] = [];
    for (const match of pyParenBody.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      pyLiterals.push(match[1].replace(/\\(.)/g, '$1'));
    }
    assert.ok(pyLiterals.length > 0, 'no string literals parsed from the python template');
    const pyTemplate = pyLiterals.join('');

    // --- TS side: walk the return expression, literal / interpolation -------
    const tsSource = readSource(join('src', 'bridge-writer.ts'));
    const fnBody =
      /export function buildTargetInjectionText\([\s\S]*?\): string \{([\s\S]*?)\n\}/.exec(tsSource)
        ?.[1];
    assert.ok(fnBody, 'buildTargetInjectionText not found in src/bridge-writer.ts');
    const returnExpr = /return \(([\s\S]*)\);/.exec(fnBody)?.[1];
    assert.ok(returnExpr, 'return expression not found in buildTargetInjectionText');

    const INTERP_MAP: Record<string, string> = {
      'input.taskId': 'TASK',
      'input.reason': 'REASON',
      'input.requestText': 'REQUEST',
      'briefing': 'BRIEFING',
      'notesDigest': 'NOTES_DIGEST',
      'framing': 'FRAMING',
      'attachments': 'ATTACHMENTS',
      'deviceSegment': 'DEVICE',
      'workContract': 'WORK_CONTRACT',
      'requesterFrame': 'REQUESTER_FRAME',
      'summaryAudience': 'SUMMARY_AUDIENCE',
      'pagingClause': 'PAGING_CLAUSE',
      'nextParenthetical': 'NEXT_PARENTHETICAL',
      'authClause': 'AUTH_CLAUSE',
      'selfRerouteClause': 'SELF_REROUTE_CLAUSE',
    };
    function mapInterpolation(expr: string): string {
      const trimmed = expr.trim();
      if (INTERP_MAP[trimmed] !== undefined) return INTERP_MAP[trimmed];
      const script = /^joinPath\(dir,\s*'([^']+)'\)$/.exec(trimmed);
      if (script) return `SCRIPTS/${script[1]}`;
      throw new Error(
        `unknown interpolation in buildTargetInjectionText: "${trimmed}" — ` +
          'extend the sync-twins interpolation map'
      );
    }

    let tsTemplate = '';
    // ${...} interpolations sit INSIDE the backtick literals, so each literal
    // is itself split into text runs and mapped interpolations, in order.
    for (const match of returnExpr.matchAll(/`((?:[^`\\]|\\.)*)`|\$\{([^}]+)\}/g)) {
      if (match[1] !== undefined) {
        let last = 0;
        for (const part of match[1].matchAll(/\$\{([^}]+)\}/g)) {
          tsTemplate += match[1].slice(last, part.index ?? 0).replace(/\\([`$\\])/g, '$1');
          tsTemplate += mapInterpolation(part[1]);
          last = (part.index ?? 0) + part[0].length;
        }
        tsTemplate += match[1].slice(last).replace(/\\([`$\\])/g, '$1');
      } else if (match[2] !== undefined) {
        tsTemplate += mapInterpolation(match[2]);
      }
    }
    assert.ok(tsTemplate.length > 0, 'no template segments parsed from the TS side');

    // --- normalize both to the same placeholder alphabet and compare ---------
    const normalizePython = (text: string): string =>
      text
        .replaceAll('{repo}/projects/voice-inbox/scripts/', 'SCRIPTS/')
        .replaceAll('{task_id}', 'TASK')
        .replaceAll('{reason}', 'REASON')
        .replaceAll('{request_text}', 'REQUEST')
        .replaceAll('{briefing}', 'BRIEFING')
        .replaceAll('{notes_digest}', 'NOTES_DIGEST')
        .replaceAll('{framing}', 'FRAMING')
        .replaceAll('{attachments}', 'ATTACHMENTS')
        .replaceAll('{device_segment}', 'DEVICE')
        .replaceAll('{work_contract}', 'WORK_CONTRACT')
        .replaceAll('{requester_frame}', 'REQUESTER_FRAME')
        .replaceAll('{summary_audience}', 'SUMMARY_AUDIENCE')
        .replaceAll('{paging_clause}', 'PAGING_CLAUSE')
        .replaceAll('{next_parenthetical}', 'NEXT_PARENTHETICAL')
        .replaceAll('{auth_clause}', 'AUTH_CLAUSE')
        .replaceAll('{self_reroute_clause}', 'SELF_REROUTE_CLAUSE');

    const pyNorm = normalizePython(pyTemplate);
    assert.ok(
      !/\{[a-z_]+\}/.test(pyNorm),
      `unmapped python placeholder remains: ${/\{[a-z_]+\}/.exec(pyNorm)?.[0]}`
    );
    assert.equal(
      tsTemplate,
      pyNorm,
      'route_task.py and bridge-writer.ts render different target injection texts'
    );

    // Brief 01 (2026-11-03): the --reason teaching line requires one short
    // PLAIN line — no internal ids or codes, no file paths, no tool names —
    // in BOTH twins (backlog codes like "AI-230" from request text used to
    // ride straight onto the card).
    // The teaching now lives in the {self_reroute_clause} slot's OPERATOR value
    // (member-injection fix, 2026-11-23): judge the operator-rendered text.
    const operatorClause = injectionSlotsForRole('operator', 't-x').selfRerouteClause;
    for (const [side, template] of [['python', pyNorm], ['ts', tsTemplate]] as const) {
      const rendered = template.replace('SELF_REROUTE_CLAUSE', operatorClause);
      assert.ok(
        rendered.includes('no internal ids or codes (AI-230, vi-, tt-, cr-, WP 1)'),
        `${side} target injection no longer teaches the no-codes register`
      );
      assert.ok(
        rendered.includes('no file paths, no tool names'),
        `${side} target injection no longer teaches the no-paths/no-tools register`
      );
      assert.ok(
        !rendered.includes('--reason "<one line>"'),
        `${side} still carries the old bare "<one line>" --reason teaching`
      );
    }
    // And the python --reason argparse help carries the same register.
    const pyHelp = /parser\.add_argument\("--reason", required=True, help=([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyHelp, 'the --reason argparse help block not found in scripts/route_task.py');
    const pyHelpText = [...(pyHelp ?? '').matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).join('');
    assert.ok(
      pyHelpText.includes('no internal ids or codes (AI-230, vi-, tt-, cr-, WP 1)'),
      'the --reason help no longer forbids internal ids/codes'
    );
  });

  it('buildAnswerPointerText renders byte-equal to task_input.py\'s check pointer line', () => {
    // --- python side: the cmd_check answered-branch print's f-string pair ---
    const pySource = readSource(join('scripts', 'task_input.py'));
    const pyMatch = /print\(f"([^"]*)"\n\s*"([^"]*)"\)/.exec(pySource);
    assert.ok(pyMatch, 'answered-branch pointer print not found in scripts/task_input.py');
    const pyNorm = (pyMatch[1] + pyMatch[2])
      .replaceAll("{request['request_id']}", 'REQ')
      .replaceAll("{request['answer_pointer']}", 'PTR');
    assert.ok(!/\{[a-z_[\]']+\}/.test(pyNorm), `unmapped python placeholder remains: ${pyNorm}`);

    // --- TS side: buildAnswerPointerText's template literal -----------------
    const tsSource = readSource(join('src', 'bridge-writer.ts'));
    const tsMatch = /export function buildAnswerPointerText\([\s\S]*?\{\s*return `([^`]*)`;/.exec(tsSource);
    assert.ok(tsMatch, 'buildAnswerPointerText not found in src/bridge-writer.ts');
    const tsNorm = tsMatch[1]
      .replaceAll('${input.requestId}', 'REQ')
      .replaceAll('${input.answerPointer}', 'PTR');
    assert.ok(!/\$\{[^}]+\}/.test(tsNorm), `unmapped TS interpolation remains: ${tsNorm}`);

    assert.equal(
      tsNorm,
      pyNorm,
      'buildAnswerPointerText and task_input.py render different answer-pointer sentences'
    );

    // And the live render, as an independent check on the actual function
    // (not just its parsed source).
    assert.equal(
      buildAnswerPointerText({ requestId: 'ir-0123456789ab', answerPointer: '/tmp/x/ir-0123456789ab.txt' }),
      'Answer for ir-0123456789ab is at /tmp/x/ir-0123456789ab.txt — read it; never repeat its value in chat.'
    );
  });

  it('steerRequestPointer renders byte-equal to route_task.py\'s STEER_REQUEST_POINTER (WP-2 delta-2, 2026-10-15)', () => {
    // --- python side: join the const's double-quoted literals in order ------
    // (escape-aware extraction — the second literal carries \" escapes)
    const pySource = readSource(join('scripts', 'route_task.py'));
    const pyParenBody =
      /STEER_REQUEST_POINTER = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyParenBody, 'STEER_REQUEST_POINTER not found in scripts/route_task.py');
    const pyLiterals: string[] = [];
    for (const match of pyParenBody.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      pyLiterals.push(match[1].replace(/\\(.)/g, '$1'));
    }
    assert.ok(pyLiterals.length > 0, 'no string literals parsed from STEER_REQUEST_POINTER');
    const pyNorm = pyLiterals
      .join('')
      .replaceAll('{repo}', 'REPO')
      .replaceAll('{task_id}', 'TASK');
    assert.ok(!/\{[a-z_]+\}/.test(pyNorm), `unmapped python placeholder remains: ${pyNorm}`);

    // --- TS side: steerRequestPointer's output for the same placeholders ----
    const tsNorm = steerRequestPointer('REPO', 'TASK');
    assert.ok(!/\$\{[^}]+\}/.test(tsNorm), `unmapped TS interpolation remains: ${tsNorm}`);

    assert.equal(
      tsNorm,
      pyNorm,
      'steerRequestPointer and STEER_REQUEST_POINTER render different clamped-request pointers'
    );
  });

  it('buildAttachmentsSegment renders byte-equal to route_task.py build_attachments_segment', () => {
    // Shared wording: the suffix const, extracted from BOTH sources the same
    // way the TARGET_INJECTION_TEMPLATE test extracts its literals.
    const tsSource = readSource(join('src', 'bridge-writer.ts'));
    const tsSuffix = /export const ATTACHMENTS_SEGMENT_SUFFIX =\s*'([^']*)';/.exec(tsSource)?.[1];
    assert.ok(tsSuffix, 'ATTACHMENTS_SEGMENT_SUFFIX not found in src/bridge-writer.ts');
    const pySource = readSource(join('scripts', 'route_task.py'));
    const pyParen = /ATTACHMENTS_SEGMENT_SUFFIX = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyParen, 'ATTACHMENTS_SEGMENT_SUFFIX block not found in scripts/route_task.py');
    const pySuffix = [...pyParen.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => m[1].replace(/\\(.)/g, '$1')).join('');
    assert.ok(pySuffix.length > 0, 'no literals parsed from the python suffix');
    assert.equal(tsSuffix, pySuffix, 'attachments segment wording drifted between TS and python');

    // Golden path lists against the live TS render (the python twin's golden
    // render is pinned python-side in tests/test_worker_scripts.py).
    assert.equal(buildAttachmentsSegment([]), '');
    assert.equal(
      buildAttachmentsSegment(['D:/x/a.png', 'D:/x/b.mp4']),
      'Attachments (2): D:/x/a.png; D:/x/b.mp4. Open them from disk when the task needs them; ' +
        'audio or video attachments can be transcribed with transcribe_voice.py. '
    );
  });

  it('buildDeviceSegment renders the §2.4 golden vectors (schema v19, 2026-09-30)', () => {
    // The device segment's goldens, pinned here TS-side against the live
    // render; the python twin's identical goldens are pinned python-side in
    // tests/test_worker_scripts.py (WP-3), same strings byte-for-byte.
    assert.equal(
      buildDeviceSegment({
        device_os: 'Android',
        device_install: 'app',
        device_timezone: 'Asia/Kolkata',
        device_locale: 'en-IN',
      }),
      "Asked from the operator's device: Android, the installed app (not the browser), timezone Asia/Kolkata, locale en-IN. "
    );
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

  it('buildLeanEntryText renders byte-equal to route_task.py build_lean_entry_text (WP-1, 2026-10-21; G2 2026-10-21)', () => {
    const pySource = readSource(join('scripts', 'route_task.py'));
    const tsSource = readSource(join('src', 'bridge-writer.ts'));

    // Shared close protocol: the suffix const, extracted from BOTH sources the
    // same way the ATTACHMENTS_SEGMENT_SUFFIX test extracts its literals.
    const tsSuffixBlock = /export const LEAN_PROTOCOL_SUFFIX =\s*([\s\S]*?);/.exec(tsSource)?.[1];
    assert.ok(tsSuffixBlock, 'LEAN_PROTOCOL_SUFFIX not found in src/bridge-writer.ts');
    const tsSuffix = [...tsSuffixBlock.matchAll(/'((?:[^'\\]|\\.)*)'/g)]
      .map((m) => m[1].replace(/\\(.)/g, '$1')).join('');
    assert.ok(tsSuffix.length > 0, 'no literals parsed from the TS lean suffix');
    const pySuffixBlock = /LEAN_PROTOCOL_SUFFIX = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pySuffixBlock, 'LEAN_PROTOCOL_SUFFIX block not found in scripts/route_task.py');
    const pySuffix = [...pySuffixBlock.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => m[1].replace(/\\(.)/g, '$1')).join('');
    assert.ok(pySuffix.length > 0, 'no literals parsed from the python lean suffix');
    assert.equal(pySuffix, tsSuffix, 'lean protocol suffix wording drifted between TS and python');

    // Both builders must actually render the suffix — a twin that dropped it
    // would still pass the literal comparison above.
    const tsLeanFn = /export function buildLeanEntryText\([\s\S]*?\): string \{([\s\S]*?)\n\}/.exec(tsSource)?.[0];
    assert.ok(tsLeanFn?.includes('LEAN_PROTOCOL_SUFFIX'), 'buildLeanEntryText no longer renders the suffix');
    const pyLeanFn = /def build_lean_entry_text\([\s\S]*?\.rstrip\(\)/.exec(pySource)?.[0];
    assert.ok(pyLeanFn?.includes('LEAN_PROTOCOL_SUFFIX'), 'build_lean_entry_text no longer renders the suffix');

    // Structural pin on the HEADER (deep-recheck-2, 2026-10-22): the python
    // f-string and the TS template literal that precede the suffix, normalized
    // to one placeholder alphabet — header drift in either twin fails here
    // without anyone hand-editing a golden on the other side.
    const pyHeader = /return \(f"((?:[^"\\]|\\.)*)"\s*\+\s*LEAN_PROTOCOL_SUFFIX\.format\(repo=repo, task_id=task_id\)\)/.exec(pyLeanFn ?? '')?.[1];
    assert.ok(pyHeader !== undefined, 'build_lean_entry_text header f-string (+ suffix format) not found');
    const tsHeader = /return \(\s*`((?:[^`\\]|\\.)*)`\s*\+\s*LEAN_PROTOCOL_SUFFIX\.replace\(\/\\\{repo\\\}\/g, input\.repoRoot\)\.replace\(\/\\\{task_id\\\}\/g, input\.taskId\)/.exec(tsLeanFn ?? '')?.[1];
    assert.ok(tsHeader !== undefined, 'buildLeanEntryText header template literal (+ suffix substitution) not found');
    const TS_INTERP: Record<string, string> = {
      'input.taskId': 'TASK',
      'input.requestText': 'REQ',
      framing: 'FRAMING',
      attachments: 'ATTACH',
      deviceSegment: 'DEVICE',
      notesDigest: 'NOTES',
    };
    const tsHeaderNorm = tsHeader.replace(/\$\{([^}]+)\}/g, (_m, expr: string) => {
      const mapped = TS_INTERP[expr.trim()];
      if (mapped === undefined) throw new Error(`unknown interpolation in buildLeanEntryText: "${expr}" — extend the map`);
      return mapped;
    }).replace(/\\([`$\\])/g, '$1');
    const pyHeaderNorm = pyHeader.replace(/\\(.)/g, '$1')
      .replace(/\{task_id\}/g, 'TASK')
      .replace(/\{request_text\}/g, 'REQ')
      .replace(/\{framing_part\}/g, 'FRAMING')
      .replace(/\{attachments\}/g, 'ATTACH')
      .replace(/\{device_segment\}/g, 'DEVICE')
      .replace(/\{notes_digest\}/g, 'NOTES');
    assert.ok(!/\{[a-z_]+\}/.test(pyHeaderNorm), `unmapped python placeholder remains: ${pyHeaderNorm}`);
    assert.equal(tsHeaderNorm, pyHeaderNorm, 'lean header drifted between route_task.py and bridge-writer.ts');

    // Golden vectors: the python twin's identical goldens are pinned in
    // tests/test_worker_scripts.py; these bytes were derived by running the
    // python builder on the same inputs.
    const SUFFIX =
      'Same voice-task protocol as before, for this task id: run ' +
      'python "<repo>/projects/voice-inbox/scripts/task_telemetry.py" start --task vi-0123456789ab ' +
      'first, post a plain progress update at least every few minutes while you work ' +
      '(python "<repo>/projects/voice-inbox/scripts/task_telemetry.py" progress --task vi-0123456789ab ' +
      '--step "<what just landed, in plain words>"), and finish with ' +
      'python "<repo>/projects/voice-inbox/scripts/task_complete.py" --task vi-0123456789ab ' +
      'under the same --summary/--short contract.';
    assert.equal(
      buildLeanEntryText({ taskId: 'vi-0123456789ab', requestText: 'hello world', repoRoot: '<repo>' }),
      `[Voice task vi-0123456789ab] hello world. ${SUFFIX}`
    );
    assert.equal(
      buildLeanEntryText({ taskId: 'vi-0123456789ab', requestText: 'hello world', repoRoot: '<repo>', framing: 'urgent' }),
      `[Voice task vi-0123456789ab] hello world. urgent ${SUFFIX}`
    );
    assert.equal(
      buildLeanEntryText({
        taskId: 'vi-0123456789ab',
        requestText: 'hello world',
        repoRoot: '<repo>',
        framing: 'urgent',
        attachments: ['D:/x/a.png'],
        device: { device_os: 'Android', device_install: 'app', device_timezone: 'Asia/Kolkata', device_locale: 'en-IN' },
      }),
      '[Voice task vi-0123456789ab] hello world. urgent Attachments (1): D:/x/a.png. ' +
        'Open them from disk when the task needs them; audio or video attachments can be ' +
        "transcribed with transcribe_voice.py. Asked from the operator's device: Android, " +
        `the installed app (not the browser), timezone Asia/Kolkata, locale en-IN. ${SUFFIX}`
    );
  });

  it('public/app.js SHELL_VERSION equals sw.js SHELL_CACHE version (vi-7790f35108f8)', () => {
    // The SSE stale-shell handshake keys off the client's declared SHELL_VERSION;
    // a drift from sw.js's actual SHELL_CACHE version would make every current
    // client look stale (or every stale one look current) to the server's replay.
    const appVersion = /const SHELL_VERSION = '(v\d+)';/.exec(readSource(join('public', 'app.js')))?.[1];
    const swVersion = /const SHELL_CACHE = 'voice-inbox-shell-(v\d+)';/.exec(readSource(join('public', 'sw.js')))?.[1];
    assert.ok(appVersion, 'SHELL_VERSION constant not found in public/app.js');
    assert.ok(swVersion, 'SHELL_CACHE declaration not found in public/sw.js');
    assert.equal(
      appVersion,
      swVersion,
      'public/app.js SHELL_VERSION drifted from public/sw.js SHELL_CACHE — the stale-shell replay would misjudge every client'
    );
  });

  it('WP-L trigger twin: the python writer stamps payload trigger, routes.ts reads it, contracts declares it (2026-11-06)', () => {
    // The trigger rides the task.received payload written by the PYTHON
    // writer and is read by the TS detail scan — a one-sided edit silently
    // drops the user-readable trigger from every machine turn. All three
    // surfaces move as one.
    const py = readSource(join('scripts', 'create_conversation_task.py'));
    assert.match(py, /received_payload\["trigger"\] = trigger/,
      "create_conversation_task.py no longer stamps the payload 'trigger' key");
    assert.match(py, /TRIGGER_SUMMARY_MAX_CHARS = 300/, 'the 300-char cap literal moved');
    const routes = readSource(join('src', 'routes.ts'));
    assert.match(routes, /\.payload\.trigger/, 'routes.ts no longer reads the received payload trigger');
    const contracts = readSource(join('src', 'contracts.ts'));
    assert.match(contracts, /trigger\?: string/, 'TaskReceivedPayload lost the trigger declaration');
    const app = readSource(join('public', 'app.js'));
    assert.match(app, /function turnRequestLabel\(task\)/, 'app.js lost the trigger-or-fallback helper');
  });

  it('NOTIF_BODY_MAX literal is the same in contracts.ts, public/app.js and public/sw.js (vi-77c9ccd3865e)', () => {
    // The notification preview cap exists once per no-build-step surface; a
    // drift would clip the same notification at different lengths depending
    // on which copy ran.
    const re = /NOTIF_BODY_MAX = (\d+)/;
    const contracts = re.exec(readSource(join('src', 'contracts.ts')))?.[1];
    const app = re.exec(readSource(join('public', 'app.js')))?.[1];
    const sw = re.exec(readSource(join('public', 'sw.js')))?.[1];
    assert.ok(contracts && app && sw, 'NOTIF_BODY_MAX literal missing in one of contracts.ts / app.js / sw.js');
    assert.equal(Number(contracts), NOTIF_BODY_MAX);
    assert.equal(app, contracts, 'public/app.js NOTIF_BODY_MAX drifted from src/contracts.ts');
    assert.equal(sw, contracts, 'public/sw.js NOTIF_BODY_MAX drifted from src/contracts.ts');
  });

  it('public/app.js STATE_TEXT pins keys and words to src/ledger.ts TASK_STATE_LABELS (AI-219; request-status wave 1)', () => {
    // The PWA's STATE_TEXT is a hardcoded 9-key object literal duplicating the
    // ledger's state vocabulary, and stateWord shows WAITING_SUBSTATE_TEXT's
    // three words for the pre-run states over it. The PWA has no build step, so
    // a state added to the ledger would render as the generic fallback word on
    // every client until someone extends STATE_TEXT — and a state removed
    // would leave a dead key. Pin the key sets exactly (same states, no extra,
    // no missing), then pin the words the operator actually sees
    // (STATE_TEXT with WAITING_SUBSTATE_TEXT overlaid) to the run-time
    // TASK_STATE_LABELS map.
    const appSource = readSource(join('public', 'app.js'));
    const stateTextBody = /\nconst STATE_TEXT = \{([\s\S]*?)\};/.exec(appSource)?.[1];
    assert.ok(stateTextBody, 'STATE_TEXT literal not found in public/app.js');
    const clientStates = new Set(
      [...stateTextBody.matchAll(/^\s*([A-Za-z_]+):/gm)].map((m) => m[1])
    );
    assert.ok(clientStates.size > 0, 'no keys parsed from public/app.js STATE_TEXT');

    const ledgerSource = readSource(join('src', 'ledger.ts'));
    const taskStatesBody = /export const TASK_STATES = \[([\s\S]*?)\] as const;/.exec(
      ledgerSource
    )?.[1];
    assert.ok(taskStatesBody, 'TASK_STATES literal not found in src/ledger.ts');
    const ledgerStates = new Set(
      [...taskStatesBody.matchAll(/'([A-Za-z_]+)'/g)].map((m) => m[1])
    );
    assert.ok(ledgerStates.size > 0, 'no entries parsed from src/ledger.ts TASK_STATES');

    // Cross-check the parsed ledger list against the live export, so a future
    // refactor (e.g. moving TASK_STATES to contracts.ts) can't silently leave
    // the regex matching a stale copy.
    assert.deepEqual(
      [...ledgerStates].sort(),
      [...TASK_STATES].sort(),
      'parsed src/ledger.ts TASK_STATES does not match the live export'
    );

    assert.deepEqual(
      [...clientStates].sort(),
      [...ledgerStates].sort(),
      'public/app.js STATE_TEXT keys drifted from src/ledger.ts TASK_STATES — ' +
        `client has [${[...clientStates].join(', ')}], ledger has [${[...ledgerStates].join(', ')}]`
    );

    const stateText = Object.fromEntries(
      [...stateTextBody.matchAll(/^\s*([a-z_]+): '([^']*)',?$/gm)].map((m) => [m[1], m[2]])
    );
    const substateBody = /^const WAITING_SUBSTATE_TEXT = \{([^}]*)\};$/m.exec(appSource)?.[1];
    assert.ok(substateBody, 'WAITING_SUBSTATE_TEXT literal not found in public/app.js');
    const substate = Object.fromEntries(
      [...substateBody.matchAll(/([a-z_]+): '([^']*)'/g)].map((m) => [m[1], m[2]])
    );
    assert.deepEqual(
      Object.keys(substate).sort(),
      ['received', 'routed', 'transcribing'],
      'WAITING_SUBSTATE_TEXT covers exactly the three pre-run states'
    );
    // The word stateWord shows for each known state: the sub-state word wins
    // for the pre-run three, STATE_TEXT for the rest. This passes while
    // STATE_TEXT still carries dead words the overlay never lets through.
    assert.deepEqual(
      { ...stateText, ...substate },
      (ledgerModule as unknown as Record<string, Record<string, string>>)['TASK_STATE_LABELS'],
      'the words the app shows drifted from src/ledger.ts TASK_STATE_LABELS'
    );
  });

  it('public/app.js TERMINAL_STATES equals the terminal set derived from src/ledger.ts TASK_TRANSITIONS (request-status wave 1)', () => {
    // The browser keeps its own terminal list (no import path to the ledger);
    // it must equal the set the ledger derives from its own table — every
    // state whose out-edges all go to cancelled — and the run-time
    // TERMINAL_TASK_STATES export, so a table edit cannot leave the client
    // treating a live state as finished (or vice versa).
    const appSource = readSource(join('public', 'app.js'));
    const terminalBody = /^const TERMINAL_STATES = \[([^\]]*)\];$/m.exec(appSource)?.[1];
    assert.ok(terminalBody, 'TERMINAL_STATES literal not found in public/app.js');
    const client = new Set([...terminalBody.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
    assert.ok(client.size > 0, 'no entries parsed from public/app.js TERMINAL_STATES');
    const derived = new Set(TASK_STATES.filter((s) => TASK_TRANSITIONS[s].every((t) => t === 'cancelled')));
    const runtime = (ledgerModule as unknown as Record<string, ReadonlySet<string>>)['TERMINAL_TASK_STATES'];
    assert.deepEqual(
      [...client].sort(),
      [...derived].sort(),
      'public/app.js TERMINAL_STATES drifted from the terminal set derived from TASK_TRANSITIONS'
    );
    assert.deepEqual(
      [...client].sort(),
      [...runtime].sort(),
      'public/app.js TERMINAL_STATES drifted from run-time TERMINAL_TASK_STATES'
    );
  });

  it('public/app.js isWaitingTask agrees with tests/fixtures/steer-marker-cases.json (request-status wave 1)', () => {
    // The browser's WAITING twin is pinned to the same shared vectors as the
    // contracts.ts derivation (task-state-spec.test.ts A6) and the python
    // newest_marker (tests/test_task_steer.py TS16). Build the real function
    // from the shipped source and drive every case through it.
    const appSource = readSource(join('public', 'app.js'));
    const start = appSource.indexOf('function isWaitingTask(');
    assert.ok(start >= 0, 'isWaitingTask not found in public/app.js');
    const end = appSource.indexOf('\n}\n', start);
    assert.ok(end > start, 'isWaitingTask body end not found');
    const src = appSource.slice(start, end + 3);
    const isWaitingTask = new Function(src + '\nreturn isWaitingTask;')() as (task: {
      state: string;
      events: Array<{ kind: string; payload: unknown }>;
    }) => boolean;
    const fixture = JSON.parse(
      readFileSync(join(PKG_ROOT, 'tests', 'fixtures', 'steer-marker-cases.json'), 'utf8')
    ) as { cases: Array<{ name: string; payloads: unknown[]; newest: number | null; waiting: boolean }> };
    for (const c of fixture.cases) {
      const payloads = c.payloads.map((p) =>
        p !== null && typeof p === 'object' && '__raw__' in (p as Record<string, unknown>) ? null : p
      );
      const receivedTask = {
        state: 'received',
        events: payloads.map((p) => ({ kind: 'task.progress', payload: p })),
      };
      assert.equal(isWaitingTask(receivedTask), c.waiting, `${c.name}: isWaitingTask(received)`);
      const runningTask = {
        state: 'running',
        events: payloads.map((p) => ({ kind: 'task.progress', payload: p })),
      };
      assert.equal(isWaitingTask(runningTask), false, `${c.name}: isWaitingTask(running)`);
    }
  });

  it('public/app.js THREAD_STATUS_TEXT byte-equals src/thread-status.ts THREAD_STATUS_WORDS (thread lifecycle)', () => {
    // The server derives the thread status token; the PWA only maps the token
    // to a word. Both the key set and every word must match, or the router
    // offer and the screen would name one status two ways.
    const appSource = readSource(join('public', 'app.js'));
    const statusSource = readSource(join('src', 'thread-status.ts'));
    const clientBody = /\nconst THREAD_STATUS_TEXT = \{([\s\S]*?)\};/.exec(appSource)?.[1];
    const serverBody = /export const THREAD_STATUS_WORDS: Readonly<Record<ThreadStatusToken, string>> = \{([\s\S]*?)\};/.exec(statusSource)?.[1];
    assert.ok(clientBody, 'THREAD_STATUS_TEXT literal not found in public/app.js');
    assert.ok(serverBody, 'THREAD_STATUS_WORDS literal not found in src/thread-status.ts');
    const parse = (body: string): Record<string, string> =>
      Object.fromEntries([...body.matchAll(/^\s*([a-z_]+): '([^']*)',?$/gm)].map((m) => [m[1], m[2]]));
    const client = parse(clientBody);
    const server = parse(serverBody);
    assert.deepEqual(Object.keys(server), [...THREAD_STATUS_TOKENS], 'parsed THREAD_STATUS_WORDS keys drifted from the live THREAD_STATUS_TOKENS export');
    assert.deepEqual(server, { ...THREAD_STATUS_WORDS }, 'parsed THREAD_STATUS_WORDS does not match the live export');
    assert.deepEqual(client, server, 'public/app.js THREAD_STATUS_TEXT drifted from src/thread-status.ts THREAD_STATUS_WORDS');
  });

  it("task_transcribe placeholder twin byte-equals ledger.ts VOICE_TRANSCRIBING_PLACEHOLDER (voice with caption)", () => {
    // A voice-only create stores request_text = VOICE_TRANSCRIBING_PLACEHOLDER,
    // and task_transcribe.py's write-back recognizes that literal to mean
    // "no caption here, the transcript becomes the request text". A drifted
    // python copy would silently append the spoken words onto a placeholder
    // instead of replacing it, so pin the two literals together.
    const pySource = readSource(join('scripts', 'task_transcribe.py'));
    const pyLiteral = /^VOICE_PLACEHOLDER = '([^']*)'$/m.exec(pySource)?.[1];
    assert.ok(pyLiteral, 'VOICE_PLACEHOLDER literal not found in scripts/task_transcribe.py');
    assert.equal(
      pyLiteral,
      VOICE_TRANSCRIBING_PLACEHOLDER,
      'task_transcribe.py VOICE_PLACEHOLDER drifted from src/ledger.ts VOICE_TRANSCRIBING_PLACEHOLDER — edit BOTH twins in one commit'
    );
    assert.equal(VOICE_TRANSCRIBING_PLACEHOLDER, '(voice recording)');
  });

  it('WP-7: the member frame, work contract and role slots are byte-equal across twins (member-tenant leak fence)', () => {
    const pySource = readSource(join('scripts', 'route_task.py'));
    const tsSource = readSource(join('src', 'bridge-writer.ts'));
    const pyParenConst = (name: string): string => {
      const paren = new RegExp(name + ' = \\(([\\s\\S]*?)\\n\\)\\n').exec(pySource)?.[1];
      const single = new RegExp(name + ' = ("(?:[^"\\\\]|\\\\.)*")\\n').exec(pySource)?.[1];
      const block = paren ?? single;
      assert.ok(block, `${name} not found in scripts/route_task.py`);
      const joined = [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
        .map((m) => m[1].replace(/\\(.)/g, (_all: string, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))).join('');
      assert.ok(joined.length > 0, `${name}: no literals parsed from the python const`);
      return joined;
    };
    const tsBacktickConst = (name: string): string => {
      const lit = new RegExp('export const ' + name + ' = `([^`]*)`;').exec(tsSource)?.[1];
      assert.ok(lit !== undefined, `export const ${name} not found in src/bridge-writer.ts`);
      return lit;
    };
    const tsQuoteConst = (name: string): string => {
      const lit = new RegExp('export const ' + name + ' =\\s*(?:"([^"]*)"|\'([^\']*)\');').exec(tsSource)?.[1]
        ?? new RegExp('export const ' + name + ' =\\s*(?:"([^"]*)"|\'([^\']*)\');').exec(tsSource)?.[2];
      assert.ok(lit !== undefined, `export const ${name} not found in src/bridge-writer.ts`);
      return lit as string;
    };

    // Pinned frame copy (§3.2): the python const (paren literals with the
    // {tenant_id} placeholder) vs the live TS render; the value carries its
    // own trailing blank line and interpolates the tenant id.
    const pyFrameTemplate = pyParenConst('MEMBER_REQUESTER_FRAME');
    const pyFrame = pyFrameTemplate.replaceAll('{tenant_id}', 't-x');
    assert.equal(memberRequesterFrame('t-x'), pyFrame,
      'the member requester frame drifted between the twins — edit BOTH in one commit');
    assert.ok(pyFrame.endsWith('pa ping.\n\n'),
      'the frame value must carry its own trailing blank line');
    assert.ok(pyFrame.includes('(tenant t-x)'),
      'the frame must interpolate the tenant id into its opening sentence');
    assert.ok(pyFrame.includes(`tenant_id = 't-x'`),
      'the frame must interpolate the tenant id into its DB-filter rule');

    // Member work contract twin (one trailing space).
    const pyMwc = pyParenConst('MEMBER_WORK_CONTRACT');
    assert.equal(MEMBER_WORK_CONTRACT, pyMwc,
      'the member work contract drifted between the twins — edit BOTH in one commit');
    assert.ok(pyMwc.endsWith('. ') && !pyMwc.endsWith('.  '),
      'the member work contract must end in one trailing space');

    // The three role-conditional slot values (operator + member, both twins).
    for (const name of ['OPERATOR_SUMMARY_AUDIENCE', 'MEMBER_SUMMARY_AUDIENCE']) {
      assert.equal(tsQuoteConst(name), pyParenConst(name),
        `${name} drifted between the twins — edit BOTH in one commit`);
    }
    for (const name of ['OPERATOR_PAGING_CLAUSE', 'MEMBER_PAGING_CLAUSE',
      'OPERATOR_NEXT_PARENTHETICAL', 'MEMBER_NEXT_PARENTHETICAL']) {
      assert.equal(tsQuoteConst(name), pyParenConst(name),
        `${name} drifted between the twins — edit BOTH in one commit`);
    }
    // Member-injection fix (2026-11-23): the auth + self-reroute clauses and
    // the member attachments suffix (backtick / quote consts on the TS side).
    for (const name of ['OPERATOR_AUTH_CLAUSE', 'MEMBER_AUTH_CLAUSE',
      'OPERATOR_SELF_REROUTE_CLAUSE', 'MEMBER_SELF_REROUTE_CLAUSE']) {
      assert.equal(tsBacktickConst(name), pyParenConst(name),
        `${name} drifted between the twins — edit BOTH in one commit`);
    }
    assert.equal(tsQuoteConst('MEMBER_ATTACHMENTS_SEGMENT_SUFFIX'),
      pyParenConst('MEMBER_ATTACHMENTS_SEGMENT_SUFFIX'),
      'MEMBER_ATTACHMENTS_SEGMENT_SUFFIX drifted between the twins — edit BOTH in one commit');

    // The live TS slot resolver agrees with the python-derived values.
    assert.deepEqual(injectionSlotsForRole('member', 't-x'), {
      requesterFrame: pyFrame,
      summaryAudience: pyParenConst('MEMBER_SUMMARY_AUDIENCE'),
      pagingClause: pyParenConst('MEMBER_PAGING_CLAUSE'),
      nextParenthetical: pyParenConst('MEMBER_NEXT_PARENTHETICAL'),
      authClause: pyParenConst('MEMBER_AUTH_CLAUSE'),
      selfRerouteClause: pyParenConst('MEMBER_SELF_REROUTE_CLAUSE'),
    }, 'injectionSlotsForRole drifted from the pinned member values');
    assert.deepEqual(injectionSlotsForRole('operator', 't-x'), {
      requesterFrame: '',
      summaryAudience: pyParenConst('OPERATOR_SUMMARY_AUDIENCE'),
      pagingClause: pyParenConst('OPERATOR_PAGING_CLAUSE'),
      nextParenthetical: pyParenConst('OPERATOR_NEXT_PARENTHETICAL'),
      authClause: pyParenConst('OPERATOR_AUTH_CLAUSE'),
      selfRerouteClause: pyParenConst('OPERATOR_SELF_REROUTE_CLAUSE'),
    }, 'injectionSlotsForRole drifted from the pinned operator values');
  });

  it('WP-7: a member render is byte-equal across twins (operator render pinned by the template test above)', () => {
    const pySource = readSource(join('scripts', 'route_task.py'));
    const pyParenBody = /TARGET_INJECTION_TEMPLATE = \(([\s\S]*?)\)\n/.exec(pySource)?.[1];
    assert.ok(pyParenBody, 'TARGET_INJECTION_TEMPLATE block not found in scripts/route_task.py');
    const pyLiterals: string[] = [];
    for (const match of pyParenBody.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      pyLiterals.push(match[1].replace(/\\(.)/g, '$1'));
    }
    const pyTemplate = pyLiterals.join('');
    assert.ok(pyTemplate.startsWith('{requester_frame}{request_text}. '),
      'the {requester_frame} slot must be the FIRST thing in the template, immediately before {request_text}');

    // Python-side member render: the template formatted with the pinned
    // member values (extracted from the python source, per the test above).
    const frame = memberRequesterFrame('t-x');
    const kw: Record<string, string> = {
      requester_frame: frame,
      summary_audience: injectionSlotsForRole('member', 't-x').summaryAudience,
      paging_clause: injectionSlotsForRole('member', 't-x').pagingClause,
      next_parenthetical: injectionSlotsForRole('member', 't-x').nextParenthetical,
      auth_clause: injectionSlotsForRole('member', 't-x').authClause,
      self_reroute_clause: injectionSlotsForRole('member', 't-x').selfRerouteClause
        .replaceAll('{repo}', 'REPO').replaceAll('{task_id}', 'TASK'),
      task_id: 'TASK', reason: 'REASON', request_text: 'REQUEST', repo: 'REPO',
      briefing: 'BRIEFING', notes_digest: '', framing: '', attachments: '', device_segment: '',
      work_contract: MEMBER_WORK_CONTRACT,
    };
    const pyRender = pyTemplate.replace(/\{(\w+)\}/g, (whole, k: string) =>
      (k in kw ? kw[k] : whole));

    const tsRender = buildTargetInjectionText({
      taskId: 'TASK', requestText: 'REQUEST', reason: 'REASON', repoRoot: 'REPO',
      conversationBriefing: 'BRIEFING', attachments: [],
      role: 'member', tenantId: 't-x',
    });
    assert.equal(tsRender, pyRender,
      'the member render drifted between route_task.py and buildTargetInjectionText — edit BOTH twins in one commit');
    assert.ok(tsRender.startsWith(frame + 'REQUEST. '),
      'the member frame renders FIRST, immediately before the request');
    assert.ok(!tsRender.includes('page via pa ping'), 'a member render never carries the operator paging clause');
    assert.ok(!tsRender.includes('what the operator reads'), 'a member render never carries the operator audience');
  });

  it('WP-7: the member briefing lookup line renders byte-equal to route_task.py\u2019s (transcribed golden)', () => {
    // The pair of independently-transcribed goldens (this constant here,
    // tests/test_member_tenant_frame.py\u2019s golden over there) pins the
    // member lookup line cross-language \u2014 the same pattern as
    // GOLDEN_BRIEFING \u2194 GOLDEN_A for the operator line. The tenant id is
    // SQLite single-quote escaped before interpolation on BOTH twins
    // (python `_sql_prompt_literal` / TS inline replace) \u2014 never a raw
    // f-string interpolation.
    const ledger = 'C:/tmp/l.sqlite';
    const cid = 'vi-aaaaaaaaaaaa';
    const tid = 't-1700000000001';
    const expected =
      'Full turn-by-turn record: sqlite3 "' + ledger + '" "SELECT created_at, request_text, ' +
      "result_summary FROM tasks WHERE conversation_id = '" + cid + "' " +
      "AND tenant_id = '" + tid + "' ORDER BY created_at ASC\". " +
      "Filter every tasks/input_requests query by tenant_id = '" + tid + "'.\n";
    assert.equal(lookupLine(cid, ledger, 'member', tid), expected,
      'the member briefing lookup line drifted from the transcribed golden \u2014 edit BOTH twins in one commit');
    // Quoting: an id carrying a single quote is escaped (doubled), never raw.
    assert.ok(
      lookupLine(cid, ledger, 'member', "t-1'--x").includes("tenant_id = 't-1''--x'"),
      'the member lookup line must escape single quotes in the tenant id');
    // Operator regression: HEAD bytes unchanged.
    assert.equal(
      lookupLine(cid, ledger),
      'Full turn-by-turn record: sqlite3 "' + ledger + '" "SELECT created_at, request_text, ' +
      "result_summary FROM tasks WHERE conversation_id = '" + cid + "' ORDER BY created_at ASC\".\n");
  });
});
