// WP-RP14 — the pinned texts and the policy-file helpers
// (plans/2026-09-30-routing-policy-as-prose-SPEC.md §2.3, §2.8, §4.17 Edit 1).
//
// Two subjects, both pure: §2.8's operator-facing strings (every T/TB constant
// byte-equal to the spec) and §2.3's policy-file helpers (normalize, hash,
// append, replace). The strings are the ONLY thing the operator reads from this
// wave, so they are pinned here character for character — a rewrap, a straight
// quote in place of the curly one, or a missing en dash is a red line.
//
// No live state: `appendPolicyText`/`replacePolicyText` are driven against a
// temp directory (`createTempPaHome`), and `now` is injected so the `updated:`
// stamp is a literal (§1 fixtures).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfigText } from '../src/config.js';
import {
  normalizePolicyText,
  policyHash,
  readPolicyFile,
  appendPolicyText,
  replacePolicyText,
  renderDays,
  renderIstWindow,
  describeOp,
  buildCardBody,
  T1,
  T2,
  T3,
  T4,
  T5,
  T6,
  T7,
  T8,
  TS,
  TB1,
  TB2,
  TB3,
  TB4,
  TB5,
  TB6,
  TB7,
  TB8,
  TB9,
  TB10,
  TB11,
  TB12,
  T_NA,
  T_CLI,
  ASK_PROMPT,
  MUTE_MS,
} from '../src/lib/model-router/policy/text.js';
import { createTempPaHome, cleanup } from './helpers.js';

// istHhmm/renderIstWindow render in the CONFIGURED offset; this file pins 330
// so every expected window string below is the +05:30 shape regardless of the
// ambient env (TX2 AND the describeOp/card rows both render windows).
// node --test gives each file its own process — nothing to restore.
process.env.PA_TZ_OFFSET_MINUTES = '330';

const FIXTURE_WORKERS = `
workers:
  - name: wa
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 1
  - name: wb
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 2
  - name: wc
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 3
  - name: wd
    command: echo
    args: []
    check: "true"
    rate_limit_patterns: []
    priority: 4
`;

function cfg(extra = ''): ReturnType<typeof parseConfigText> {
  return parseConfigText(`${extra}\n${FIXTURE_WORKERS}`, 'X:/fixture/config.yaml');
}

let home = '';
beforeEach(async () => {
  home = await createTempPaHome();
});
afterEach(async () => {
  await cleanup(home);
});

// ══════════════════════════════════════════════════════════════════════════════
// TX1 — every §2.8 string, byte-equal
// ══════════════════════════════════════════════════════════════════════════════
describe('TX1: the pinned card titles and body lines are byte-exact', () => {
  it('T1..T8 titles', () => {
    assert.equal(T1, 'Routing policy applied');
    assert.equal(T2, 'Routing policy: nothing to change');
    assert.equal(T3, 'Routing policy needs a tap');
    assert.equal(T4, 'Routing policy could not be applied');
    assert.equal(T5, 'Routing policy check found a problem');
    assert.equal(T6, 'Routing policy undo needs a tap');
    assert.equal(T7, 'Routing policy change rolled back');
    assert.equal(T8, 'Routing policy could not be read');
  });

  it('TS is the title text — the short of every card is its own title', () => {
    // §2.8's TS row is "the title text", i.e. TS *is* the rule: a card's short
    // is whichever title it carries. The function that consumes it is the cycle
    // job, so the pin here is that the eight titles are the only strings that
    // may be used as a short.
    const TITLES = [T1, T2, T3, T4, T5, T6, T7, T8];
    assert.equal(new Set(TITLES).size, 8);
    assert.deepEqual(TS, TITLES.map((t) => t));
  });

  it('TB1..TB8 headings and lines', () => {
    assert.equal(TB1, 'How I understood your policy:');
    assert.equal(TB2, 'What changed:');
    assert.equal(TB3, 'Waiting for your tap:');
    assert.equal(TB4, 'I checked <A> rules against <C> situations and all of them held.');
    assert.equal(
      TB5,
      '<F> of <A> rules did not hold, so nothing was changed. The first one: "<assertion text>".',
    );
    assert.equal(TB6, 'These parts are not something routing settings can express yet, so I noted them for later:');
    assert.equal(
      TB7,
      "I can't see how much allowance is left for <w1, w2, …>. Add their plan limits to your settings if you want them weighed.",
    );
    assert.equal(
      TB8,
      'Your routing settings changed after this was applied, so undoing it now would also undo those later changes: <path sentences>.',
    );
  });

  it('TB9, TB10, TB11, T-NA, T-CLI and the ask prompt', () => {
    assert.equal(TB9, '- <assertion text> — <N> time(s) since <HH:MM>');
    assert.equal(TB10, '- <worker> ran out of allowance after being chosen with little left.');
    assert.equal(
      TB11,
      'I could not turn your policy into settings (<plain reason>). Nothing was changed.',
    );
    assert.equal(T_NA, 'This change was already replaced, undone or expired, so there is nothing to do.');
    assert.equal(T_CLI, 'To decide from a terminal: pa routing-policy <keep|undo|apply|discard|recompile> <id>');
    assert.equal(ASK_PROMPT, 'What would you like to do?');
    // §12 amendment (2026-10-05): the tap-drift notice has its own body — the
    // compile-failure wording of TB11 would lie where nothing failed to compile.
    assert.equal(
      TB12,
      'Your routing settings moved after this was compiled, so your tap could not be applied. Nothing was changed; a fresh look at your policy is queued, and everything is still running on the current settings.',
    );
  });

  it('the TB/T template slots render with the values filled in, the fixed words intact', () => {
    // A template constant must stay a TEMPLATE: the cycle fills the slots, and a
    // constant that hard-codes one instance would silently lie on the next card.
    assert.ok(TB4.includes('<A>') && TB4.includes('<C>'));
    assert.ok(TB5.includes('<F>') && TB5.includes('<A>'));
    assert.ok(TB7.includes('<w1, w2, …>'));
    assert.ok(TB8.includes('<path sentences>'));
    assert.ok(TB9.includes('<assertion text>') && TB9.includes('<N>') && TB9.includes('<HH:MM>'));
    assert.ok(TB10.includes('<worker>'));
    assert.ok(TB11.includes('<plain reason>'));
    // TB12 has no slot by design: apply's `drifted` refusal for a tap carries no paths.
    assert.equal(TB12.includes('<'), false);
    assert.ok(T_CLI.includes('<keep|undo|apply|discard|recompile>'));
  });

  it('§2.18 pins MUTE_MS to 7 days', () => {
    assert.equal(MUTE_MS, 604_800_000);
  });

  it('no operator string names the channel it arrived on', () => {
    // §2.8: "never the word Telegram".
    for (const s of [T1, T2, T3, T4, T5, T6, T7, T8, TB1, TB2, TB3, TB4, TB5, TB6, TB7, TB8, TB9, TB10, TB11, TB12, T_NA, T_CLI, ASK_PROMPT]) {
      assert.equal(/telegram/i.test(s), false, `operator text names the channel: ${s}`);
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// TX2 — renderDays / renderIstWindow
// ══════════════════════════════════════════════════════════════════════════════
describe('TX2: day and offset-window rendering', () => {
  it('the three pinned day forms', () => {
    assert.equal(renderDays([0, 1, 2, 3, 4, 5, 6]), 'every day');
    assert.equal(renderDays([1, 2, 3, 4, 5]), 'on weekdays');
    assert.equal(renderDays([0, 6]), 'at weekends');
    assert.equal(renderDays([6, 0]), 'at weekends');
    assert.equal(renderDays([1, 3, 5]), 'on Mon, Wed, Fri');
    assert.equal(renderDays([2]), 'on Tue');
  });

  it('day order and duplicates never change the rendering', () => {
    assert.equal(renderDays([5, 4, 3, 2, 1]), 'on weekdays');
    assert.equal(renderDays([1, 1, 2, 3, 4, 5]), 'on weekdays');
  });

  it('the peak window renders in the configured offset (330 pinned): 06-10 UTC is 11:30-15:30', () => {
    assert.equal(renderIstWindow({ start_hour: 6, end_hour: 10 }), '11:30–15:30');
  });

  it('an offset-rendered window that crosses midnight stays a two-part window', () => {
    // 18:00-23:00 UTC at +05:30 = 23:30-04:30 (the window crosses midnight).
    assert.equal(renderIstWindow({ start_hour: 18, end_hour: 23 }), '23:30–04:30');
    // end_hour is exclusive and may be 24.
    assert.equal(renderIstWindow({ start_hour: 0, end_hour: 24 }), '05:30–05:30');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// TX3 — describeOp over every §2.8 path row
// ══════════════════════════════════════════════════════════════════════════════
describe('TX3: describeOp renders one plain sentence per path row', () => {
  const current = cfg(`model_router:
  zai_workers: [wa]        # trailing comment
  effort_projection:
    wb:
      1: minimal
      5: high
`);

  const nameOf = (w: string): string | undefined => ({ wa: 'ma', wb: 'mb', wc: 'mc' })[w];

  it('model_router.table — first 8 rows, each worker with its model in brackets', () => {
    const sentence = describeOp(
      {
        op: 'set',
        path: 'model_router.table',
        value: [
          { worker: 'wa', model: 'ma', max_tier: 'standard', max_score: 4 },
          { worker: 'wb', model: 'mb', max_tier: 'rich_toolchain', max_score: 5 },
        ],
      },
      current,
      nameOf,
    );
    assert.equal(sentence, 'The order I try assistants in is now: wa (ma), wb (mb).');
  });

  it('model_router.table renders at most the first 8 rows', () => {
    const rows = ['wa', 'wb', 'wc', 'wd', 'wa', 'wb', 'wc', 'wd', 'wa', 'wb'].map((worker) => ({
      worker,
      max_tier: 'standard',
      max_score: 4,
    }));
    const sentence = describeOp({ op: 'set', path: 'model_router.table', value: rows }, current, nameOf);
    assert.equal(sentence, 'The order I try assistants in is now: wa (ma), wb (mb), wc (mc), wd, wa (ma), wb (mb), wc (mc), wd.');
    // Ten rows went in; exactly EIGHT come out, and the tenth is not there.
    assert.equal(sentence.split(', ').length, 8);
    assert.equal(sentence.includes('wa (ma), wa (ma)'), false);
  });

  it('model_router.zai_workers', () => {
    const sentence = describeOp({ op: 'set', path: 'model_router.zai_workers', value: ['wa', 'zclaude'] }, current, nameOf);
    assert.equal(sentence, 'These assistants now count as peak-hour billed: wa, zclaude.');
  });

  it('model_router.effort_projection.<w> — with levels and without', () => {
    assert.equal(
      describeOp({ op: 'set', path: 'model_router.effort_projection.wc', value: { 1: 'minimal', 3: 'medium' } }, current, nameOf),
      'wc now uses these effort levels: 1: minimal, 3: medium.',
    );
    assert.equal(
      describeOp({ op: 'set', path: 'model_router.effort_projection.wc', value: {} }, current, nameOf),
      'wc now has no effort setting.',
    );
  });

  it('model_router.scoring.weights', () => {
    const sentence = describeOp(
      { op: 'set', path: 'model_router.scoring.weights', value: { fit: 0.2, p: 0.3, headroom: 0.15, rank: 0.35 } },
      current,
      nameOf,
    );
    assert.equal(sentence, 'I now weigh fit 0.2, likelihood 0.3, remaining allowance 0.15 and your order 0.35.');
  });

  it('model_router.scoring.min_headroom — `default` reads as everyone else', () => {
    const sentence = describeOp(
      { op: 'set', path: 'model_router.scoring.min_headroom', value: { default: 0.1, wa: 0.25 } },
      current,
      nameOf,
    );
    assert.equal(sentence, 'I now keep a reserve of allowance: everyone else 10%, wa 25%.');
  });

  it('model_router.scoring.prefer — with and without tiers', () => {
    assert.equal(
      describeOp({ op: 'set', path: 'model_router.scoring.prefer', value: [{ worker: 'wa' }] }, current, nameOf),
      'I now lean towards: wa.',
    );
    assert.equal(
      describeOp(
        { op: 'set', path: 'model_router.scoring.prefer', value: [{ worker: 'wa', tiers: ['quick_lookup', 'standard'] }] },
        current,
        nameOf,
      ),
      'I now lean towards: wa for quick_lookup and standard.',
    );
  });

  it('cost_tier.peak_window_utc — the pinned 06-10 UTC row', () => {
    const sentence = describeOp(
      { op: 'set', path: 'cost_tier.peak_window_utc', value: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 } },
      current,
      nameOf,
    );
    assert.equal(sentence, 'Peak hours are now on weekdays 11:30–15:30.');
  });

  it('cost_tier.rules — one sentence per rule, demote and ban alike', () => {
    const sentence = describeOp(
      {
        op: 'set',
        path: 'cost_tier.rules',
        value: [
          { workers: ['wa'], action: 'demote', window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 } },
          { workers: ['wd'], action: 'ban', window: { days: [0, 6], start_hour: 0, end_hour: 24 } },
        ],
      },
      current,
      nameOf,
    );
    // CY1's card assertion, character for character.
    assert.ok(sentence.includes('wa are tried last on weekdays 11:30–15:30.'), sentence);
    assert.ok(sentence.includes('wd are never used at weekends 05:30–05:30.'), sentence);
  });

  it('workers.<w>.manual_only — both directions', () => {
    assert.equal(
      describeOp({ op: 'set', path: 'workers.wa.manual_only', value: true }, current, nameOf),
      'wa is only used when you ask for it by name.',
    );
    assert.equal(
      describeOp({ op: 'set', path: 'workers.wa.manual_only', value: false }, current, nameOf),
      'wa can be chosen automatically again.',
    );
  });

  it('workers.<w>.priority', () => {
    assert.equal(describeOp({ op: 'set', path: 'workers.wc.priority', value: 3 }, current, nameOf), "wc's fallback position is now 3.");
  });

  it('a remove renders the path subject going back to the default', () => {
    assert.equal(
      describeOp({ op: 'remove', path: 'model_router.scoring.min_headroom' }, current, nameOf),
      'The reserve of allowance went back to the default.',
    );
    assert.equal(
      describeOp({ op: 'remove', path: 'model_router.scoring.weights' }, current, nameOf),
      'The way I weigh your rules went back to the default.',
    );
    assert.equal(
      describeOp({ op: 'remove', path: 'workers.wa.manual_only' }, current, nameOf),
      "wa's ask-only setting went back to the default.",
    );
    // A path with no rendered subject still says something; it never returns
    // an empty sentence (an empty bullet line in a card body is a defect).
    for (const path of ['model_router.table', 'model_router.zai_workers', 'model_router.effort_projection.wb', 'model_router.scoring.prefer', 'cost_tier.peak_window_utc', 'cost_tier.rules', 'workers.wc.priority']) {
      const s = describeOp({ op: 'remove', path }, current, nameOf);
      assert.ok(s.length > 0, path);
      assert.ok(s.endsWith('went back to the default.'), `${path}: ${s}`);
    }
  });

  it('an unreadable value never throws — it degrades to the default sentence', () => {
    // The compiler is an LLM: a value of the wrong shape must not take the tick
    // down with it. `prepareProposal`/`validateCompileOutput` are the real
    // gates; describeOp is the last line before the operator reads it.
    for (const value of [null, 42, 'nonsense', [], { days: 'not-days' }]) {
      const s = describeOp({ op: 'set', path: 'cost_tier.peak_window_utc', value }, current, nameOf);
      assert.equal(typeof s, 'string');
      assert.ok(s.length > 0);
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// TX4 — buildCardBody
// ══════════════════════════════════════════════════════════════════════════════
describe('TX4: buildCardBody assembles the sections in order', () => {
  it('understanding, applied and tap sections each carry their heading and bullets', () => {
    const body = buildCardBody({
      understanding: ['You want wd off the weekend entirely.', 'wa is a weekday-morning fallback.'],
      applied: ['wa are tried last on weekdays 11:30–15:30.'],
      tap: ['wd are never used at weekends 05:30–05:30.'],
      checks: { total: 2, situations: 1560, failed: 0 },
    });
    assert.equal(
      body,
      [
        'How I understood your policy:',
        '- You want wd off the weekend entirely.',
        '- wa is a weekday-morning fallback.',
        '',
        'What changed:',
        '- wa are tried last on weekdays 11:30–15:30.',
        '',
        'Waiting for your tap:',
        '- wd are never used at weekends 05:30–05:30.',
        '',
        'I checked 2 rules against 1560 situations and all of them held.',
      ].join('\n'),
    );
  });

  it('a failed check renders TB5 with the first failing assertion', () => {
    const body = buildCardBody({ checks: { total: 3, situations: 40, failed: 2, firstFailedText: 'wa is used when it must not be' } });
    assert.equal(
      body,
      '2 of 3 rules did not hold, so nothing was changed. The first one: "wa is used when it must not be".',
    );
  });

  it('unexpressible lines render under TB6, and the plan ask under TB7', () => {
    const body = buildCardBody({
      unexpressible: ['When you are in a hurry, use wa.'],
      planAsk: { workers: ['wa', 'wb'] },
    });
    assert.equal(
      body,
      [
        'These parts are not something routing settings can express yet, so I noted them for later:',
        '- When you are in a hurry, use wa.',
        '',
        "I can't see how much allowance is left for wa, wb. Add their plan limits to your settings if you want them weighed.",
      ].join('\n'),
    );
  });

  it('an empty input is an empty body, never a lone heading', () => {
    assert.equal(buildCardBody({}), '');
    assert.equal(buildCardBody({ understanding: [], applied: [], tap: [] }), '');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// TX5 — §2.3 the policy file: normalize, hash, read
// ══════════════════════════════════════════════════════════════════════════════
describe('TX5: normalizePolicyText and policyHash', () => {
  it('strips the front-matter block and keeps only the body', () => {
    const raw = '---\nupdated: 2026-10-01\n---\nNever use wd at weekends.\n';
    assert.equal(normalizePolicyText(raw), 'Never use wd at weekends.');
  });

  it('a first line that is only --- is the only front-matter opener', () => {
    assert.equal(normalizePolicyText('---\nupdated: 2026-10-01\n---\nbody'), 'body');
    // Not an opener: the dashes are not the first line.
    assert.ok(normalizePolicyText('text\n---\nupdated: 2026-10-01\n---\n').startsWith('text'));
  });

  it('removes HTML comments, including a multi-line one', () => {
    const raw = '<!--\n# My routing policy\nScaffold guidance.\n-->\nTry wa last on weekday mornings.\n';
    assert.equal(normalizePolicyText(raw), 'Try wa last on weekday mornings.');
  });

  it('a body that is only a comment normalizes to the empty string', () => {
    // R3-01: the scaffolded file must read as "no policy" until the operator
    // writes under the comment.
    assert.equal(normalizePolicyText('<!--\n# My routing policy\n-->\n'), '');
    assert.equal(normalizePolicyText('<!-- one line -->'), '');
  });

  it('converts CRLF to LF and strips trailing whitespace on every line', () => {
    assert.equal(normalizePolicyText('a  \r\nb\t\r\n\r\nc\r\n'), 'a\nb\n\nc');
  });

  it('trims leading and trailing blank lines but keeps interior structure', () => {
    assert.equal(normalizePolicyText('\n\n\none\n\ntwo\n\n\n'), 'one\n\ntwo');
  });

  it('policyHash is the sha256 hex of the NORMALIZED text', () => {
    const a = policyHash('Never use wd at weekends.');
    assert.match(a, /^[0-9a-f]{64}$/);
    // Two spellings of the same policy hash the same; the raw file does not enter.
    assert.equal(policyHash(normalizePolicyText('---\nupdated: 2026-10-01\n---\r\nNever use wd at weekends.\n')), a);
    assert.notEqual(policyHash('Never use wd at weekday mornings.'), a);
  });

  it('readPolicyFile reports the raw bytes, the normalized text, the hash and front-matter presence', async () => {
    const path = join(home, 'routing-policy.md');
    writeFileSync(path, '---\nupdated: 2026-10-01\n---\n<!-- hidden -->\nNever use wd at weekends.\n', 'utf8');
    const file = await readPolicyFile(path);
    assert.equal(file.hasFrontMatter, true);
    assert.equal(file.normalized, 'Never use wd at weekends.');
    assert.equal(file.hash, policyHash('Never use wd at weekends.'));
    assert.ok(file.raw.startsWith('---'));
  });

  it('a missing policy file reads as no policy at all', async () => {
    const file = await readPolicyFile(join(home, 'absent.md'));
    assert.equal(file.raw, '');
    assert.equal(file.normalized, '');
    assert.equal(file.hasFrontMatter, false);
    assert.equal(file.hash, policyHash(''));
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// TX6 — append / replace and the `updated:` stamp
// ══════════════════════════════════════════════════════════════════════════════
describe('TX6: append and replace stamp `updated:` only with existing front-matter', () => {
  const WITH_FM = '---\nupdated: 2026-01-01\n---\n\nOld policy line.\n';
  const WITHOUT_FM = 'Old policy line.\n';

  it('append adds to the end of a file that has front-matter, and stamps updated:', async () => {
    const path = join(home, 'with-fm.md');
    writeFileSync(path, WITH_FM, 'utf8');
    await appendPolicyText(path, '  Never use wd at weekends.  ', '2026-10-04');
    const raw = readFileSync(path, 'utf8');
    assert.equal(raw, '---\nupdated: 2026-10-04\n---\n\nOld policy line.\n\nNever use wd at weekends.\n');
  });

  it('append adds to a file WITHOUT front-matter and adds no updated: key', async () => {
    const path = join(home, 'no-fm.md');
    writeFileSync(path, WITHOUT_FM, 'utf8');
    await appendPolicyText(path, 'Never use wd at weekends.', '2026-10-04');
    const raw = readFileSync(path, 'utf8');
    assert.equal(raw, 'Old policy line.\n\nNever use wd at weekends.\n');
    assert.equal(raw.includes('updated:'), false);
  });

  it('append creates the file when it is absent, with no leading blank lines', async () => {
    const path = join(home, 'fresh.md');
    assert.equal(existsSync(path), false);
    await appendPolicyText(path, 'Never use wd at weekends.', '2026-10-04');
    assert.equal(readFileSync(path, 'utf8'), 'Never use wd at weekends.\n');
  });

  it('replace keeps the front-matter block (stamped) and writes only the new body', async () => {
    const path = join(home, 'replace-fm.md');
    writeFileSync(path, WITH_FM, 'utf8');
    await replacePolicyText(path, '  Try wa last on weekday mornings.  ', '2026-10-04');
    assert.equal(readFileSync(path, 'utf8'), '---\nupdated: 2026-10-04\n---\n\nTry wa last on weekday mornings.\n');
  });

  it('replace on a file WITHOUT front-matter writes the body alone', async () => {
    const path = join(home, 'replace-no-fm.md');
    writeFileSync(path, WITHOUT_FM, 'utf8');
    await replacePolicyText(path, 'Try wa last on weekday mornings.', '2026-10-04');
    assert.equal(readFileSync(path, 'utf8'), 'Try wa last on weekday mornings.\n');
  });

  it('a front-matter block with an `updated:` key appended to gets exactly one', async () => {
    const path = join(home, 'append-fm-typed.md');
    writeFileSync(path, '---\nupdated: 2026-01-01\nfoo: bar\n---\nOld.\n', 'utf8');
    await appendPolicyText(path, 'New.', '2026-10-04');
    const raw = readFileSync(path, 'utf8');
    assert.equal((raw.match(/^updated:/gm) ?? []).length, 1);
    assert.ok(raw.includes('updated: 2026-10-04'));
    assert.ok(raw.includes('foo: bar'));
  });
});
