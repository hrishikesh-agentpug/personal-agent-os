import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { jargonFindings } from '../src/lib/docs-lint.js';
import { SYSTEMIC_FAMILY_KEYS } from '../src/lib/systemic-types.js';
import {
  REVIEW_KINDS,
  REVIEW_CHOICES,
  REVIEW_REQUEST_TEXT,
  REVIEW_FORM_PROMPT,
  SURFACE_TEXT,
  NOT_APPLICABLE_REASONS,
  FAILED_REASONS,
  REVIEW_WITHDRAWN_SUMMARY,
  REVIEW_WITHDRAWN_SHORT,
  REVIEW_SUPERSEDED_SUMMARY,
  REVIEW_UNREADABLE_SUMMARY,
  REVIEW_REQUEST_MISSING_SUMMARY,
  REVIEW_UNSAFE_SUMMARY,
  choiceForLabel,
  choiceLabel,
  decideLine,
  humanizeName,
  familyLabel,
  plainDate,
  plainDateFromIstDate,
  clampText,
  sanitizeReasonExcerpt,
  itemLabel,
  outcomeText,
  alreadyDecidedText,
  notApplicableText,
  refusedText,
  failedText,
  laterText,
  reviewTitle,
  reviewShort,
  buildReviewCardBody,
  buildOutcomeSummary,
  reportLineOpened,
  reportLineExistsToday,
  reportLineSkipped,
} from '../src/lib/self-improver-review-text.js';

/** The tokens that must never reach operator-visible review text. */
const FORBIDDEN_TOKENS = ['Telegram', 'telegram', 'vi-', 'ledger', 'worker', 'JSON', '`'];

/** Wrap content in a user-facing fence so jargonFindings scans it. */
function fenced(text: string): string {
  return `<!-- user-facing -->\n${text}\n<!-- /user-facing -->`;
}

/** Collect every fully-static fixed string the module produces. */
function allFixedStrings(): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  for (const kind of REVIEW_KINDS) {
    for (const c of REVIEW_CHOICES[kind]) {
      out.push({ name: `${kind}/${c.key}/label`, text: c.label });
      out.push({ name: `${kind}/${c.key}/note`, text: c.note });
    }
    out.push({ name: `${kind}/decide`, text: decideLine(kind) });
  }
  out.push({ name: 'REVIEW_REQUEST_TEXT', text: REVIEW_REQUEST_TEXT });
  out.push({ name: 'REVIEW_FORM_PROMPT', text: REVIEW_FORM_PROMPT });
  out.push({ name: 'SURFACE_TEXT.pwa', text: SURFACE_TEXT.pwa });
  out.push({ name: 'SURFACE_TEXT.telegram', text: SURFACE_TEXT.telegram });
  out.push({ name: 'SURFACE_TEXT.cli', text: SURFACE_TEXT.cli });
  for (const [k, v] of Object.entries(NOT_APPLICABLE_REASONS)) out.push({ name: `reason/${k}`, text: v });
  for (const [k, v] of Object.entries(FAILED_REASONS)) out.push({ name: `reason/${k}`, text: v });
  out.push({ name: 'REVIEW_WITHDRAWN_SUMMARY', text: REVIEW_WITHDRAWN_SUMMARY });
  out.push({ name: 'REVIEW_WITHDRAWN_SHORT', text: REVIEW_WITHDRAWN_SHORT });
  out.push({ name: 'REVIEW_SUPERSEDED_SUMMARY', text: REVIEW_SUPERSEDED_SUMMARY });
  out.push({ name: 'REVIEW_UNREADABLE_SUMMARY', text: REVIEW_UNREADABLE_SUMMARY });
  out.push({ name: 'REVIEW_REQUEST_MISSING_SUMMARY', text: REVIEW_REQUEST_MISSING_SUMMARY });
  out.push({ name: 'REVIEW_UNSAFE_SUMMARY', text: REVIEW_UNSAFE_SUMMARY });
  out.push({ name: 'reportLineOpened.1', text: reportLineOpened(1, 'Nightly review · 28 Sep') });
  out.push({ name: 'reportLineOpened.n', text: reportLineOpened(3, 'Nightly review · 28 Sep') });
  out.push({ name: 'reportLineExistsToday', text: reportLineExistsToday('Nightly review · 28 Sep') });
  out.push({ name: 'reportLineSkipped', text: reportLineSkipped('the app is off') });
  out.push({ name: 'reviewTitle', text: reviewTitle('2026-09-28') });
  out.push({ name: 'reviewShort.1', text: reviewShort(1) });
  out.push({ name: 'reviewShort.n', text: reviewShort(3) });
  return out;
}

describe('self-improver-review-text', () => {
  describe('golden card body (exact-string pin of the §3.1 template)', () => {
    it('renders the full card body byte-for-byte', () => {
      const body = buildReviewCardBody({
        title: 'Nightly review · 28 Sep',
        stepCounts: { 'applied-change': 1, draft: 2, subsystem: 1, family: 1, cluster: 1 },
        steps: [
          { label: 'Change to Reminders', decide: 'This change was made automatically to an important skill. Keep it, or put things back the way they were.' },
          { label: 'New skill: Weather', decide: 'This was suggested overnight but did not pass the automatic checks. Install it anyway, or throw it away.' },
          { label: 'Fix for Notifier', decide: 'This was suggested overnight but did not pass the automatic checks. Install it anyway, or throw it away.' },
          { label: 'Recurring problem: Replies failing to deliver and retrying', decide: 'This problem keeps coming back. An automatic fix can be tried tonight, with the usual safety checks.' },
          { label: 'Alerts: Complaints that are still open', decide: 'You keep getting these alerts. Stop them for now, or keep them coming.' },
          { label: 'Your complaint: "the answer did not help"', decide: 'You flagged a problem with an answer, and it still looks unresolved.' },
        ],
        carried: 3,
        noStepList: [
          { label: 'Alerts: Conversations that stopped moving', reason: 'no details recorded' },
        ],
      });
      assert.equal(body, [
        '# Nightly review · 28 Sep',
        '',
        '## What happened overnight',
        '- 1 automatic change needs your decision',
        '- 2 suggestions wait for you',
        '- 1 recurring problem could be fixed tonight',
        '- 1 alert group could be muted',
        '- 1 complaint could be marked handled',
        '',
        '## Needs your decision',
        '1. **Change to Reminders** — This change was made automatically to an important skill. Keep it, or put things back the way they were.',
        '2. **New skill: Weather** — This was suggested overnight but did not pass the automatic checks. Install it anyway, or throw it away.',
        '3. **Fix for Notifier** — This was suggested overnight but did not pass the automatic checks. Install it anyway, or throw it away.',
        '4. **Recurring problem: Replies failing to deliver and retrying** — This problem keeps coming back. An automatic fix can be tried tonight, with the usual safety checks.',
        '5. **Alerts: Complaints that are still open** — You keep getting these alerts. Stop them for now, or keep them coming.',
        '6. **Your complaint: "the answer did not help"** — You flagged a problem with an answer, and it still looks unresolved.',
        '',
        '3 more suggestions not listed — they come back in the next nightly review.',
        '',
        '## Also noted — nothing for you to decide',
        '- Alerts: Conversations that stopped moving — no details recorded',
        '',
        'Decide in the app — anything left on Later comes back tomorrow.',
      ].join('\n'));
    });

    it('omits count lines for kinds with zero steps and the carried/no-step sections when empty', () => {
      const body = buildReviewCardBody({
        title: 'Nightly review · 28 Sep',
        stepCounts: { draft: 1 },
        steps: [
          { label: 'New skill: Weather', decide: 'This was suggested overnight but did not pass the automatic checks. Install it anyway, or throw it away.' },
        ],
        carried: 0,
        noStepList: [],
      });
      assert.equal(body, [
        '# Nightly review · 28 Sep',
        '',
        '## What happened overnight',
        '- 1 suggestion waits for you',
        '',
        '## Needs your decision',
        '1. **New skill: Weather** — This was suggested overnight but did not pass the automatic checks. Install it anyway, or throw it away.',
        '',
        'Decide in the app — anything left on Later comes back tomorrow.',
      ].join('\n'));
    });
  });

  describe('golden outcome summary (exact-string pin of the §3.1 template)', () => {
    it('renders decided items then the later tail', () => {
      const summary = buildOutcomeSummary(
        [
          { label: 'Change to Reminders', text: 'Kept the change to Reminders.' },
          { label: 'New skill: Weather', text: 'Installed the new skill Weather.' },
        ],
        [{ label: 'Alerts: Complaints that are still open' }],
      );
      assert.equal(summary, [
        '**Your decisions**',
        '- Kept the change to Reminders.',
        '- Installed the new skill Weather.',
        '- Alerts: Complaints that are still open: left for later.',
      ].join('\n'));
    });

    it('omits the later tail when nothing was left for later', () => {
      const summary = buildOutcomeSummary(
        [{ label: 'Change to Reminders', text: 'Kept the change to Reminders.' }],
        [],
      );
      assert.equal(summary, '**Your decisions**\n- Kept the change to Reminders.');
    });
  });

  describe('fixed strings are clean', () => {
    it('every fixed template/label/note/decide/prompt has 0 jargonFindings and no forbidden tokens', () => {
      for (const { name, text } of allFixedStrings()) {
        const findings = jargonFindings(name, fenced(text));
        assert.equal(findings.length, 0, `${name}: ${findings.map((f) => f.message).join('; ')}`);
        for (const token of FORBIDDEN_TOKENS) {
          assert.ok(!text.includes(token), `${name} contains forbidden token "${token}": ${text}`);
        }
      }
    });

    it('planted "config" yields exactly 1 J1 finding (can-fail proof for the jargon arm)', () => {
      const findings = jargonFindings('review-text', fenced('This uses config.'));
      assert.equal(findings.length, 1);
      assert.equal(findings[0].term, 'config');
    });

    it('decide lines are ≤ 200 chars', () => {
      for (const kind of REVIEW_KINDS) {
        assert.ok(decideLine(kind).length <= 200, `${kind} decide line is ${decideLine(kind).length} chars`);
      }
    });

    it('item labels clamp to 60 chars even for huge inputs', () => {
      const long = 'x'.repeat(200);
      for (const kind of REVIEW_KINDS) {
        const label = itemLabel(kind, { name: long, target: long, family: long, complaintText: long });
        assert.ok(label.length <= 60, `${kind} label is ${label.length} chars`);
      }
    });
  });

  describe('choiceForLabel', () => {
    it('matches labels exactly and falls back to later for anything else', () => {
      assert.equal(choiceForLabel('applied-change', 'Keep'), 'keep');
      assert.equal(choiceForLabel('applied-change', 'Undo'), 'undo');
      assert.equal(choiceForLabel('applied-change', 'Later'), 'later');
      assert.equal(choiceForLabel('draft', 'Install'), 'install');
      assert.equal(choiceForLabel('draft', 'Discard'), 'discard');
      assert.equal(choiceForLabel('subsystem', 'Fix tonight'), 'fix-tonight');
      assert.equal(choiceForLabel('subsystem', 'Not now'), 'not-now');
      assert.equal(choiceForLabel('family', 'Mute'), 'mute');
      assert.equal(choiceForLabel('family', 'Keep alerting'), 'keep-alerting');
      assert.equal(choiceForLabel('cluster', 'Mark handled'), 'mark-handled');
      assert.equal(choiceForLabel('cluster', 'Keep tracking'), 'keep-tracking');
      // free text / empty / a key instead of a label ⇒ later
      assert.equal(choiceForLabel('applied-change', 'keep'), 'later');
      assert.equal(choiceForLabel('applied-change', 'whatever'), 'later');
      assert.equal(choiceForLabel('applied-change', ''), 'later');
    });

    it('choiceLabel maps a key back to its label', () => {
      assert.equal(choiceLabel('applied-change', 'keep'), 'Keep');
      assert.equal(choiceLabel('subsystem', 'fix-tonight'), 'Fix tonight');
      assert.equal(choiceLabel('family', 'mute'), 'Mute');
      assert.equal(choiceLabel('cluster', 'mark-handled'), 'Mark handled');
      assert.equal(choiceLabel('applied-change', 'nonexistent'), undefined);
    });
  });

  describe('familyLabel', () => {
    it('covers every SYSTEMIC_FAMILY value with a fixed plain label', () => {
      for (const key of SYSTEMIC_FAMILY_KEYS) {
        const label = familyLabel(key);
        assert.ok(label.length > 0, `${key} has an empty label`);
        assert.ok(!label.includes('sys-'), `${key} label still carries the raw id: ${label}`);
        assert.ok(!label.includes('Unnamed'), `${key} fell back to the generic label: ${label}`);
      }
    });

    it('falls back to humanizeName for unknown keys', () => {
      assert.equal(familyLabel('some-unknown-family'), 'Some unknown family');
    });
  });

  describe('helpers', () => {
    it('humanizeName', () => {
      assert.equal(humanizeName('sys-delivery-dlq-churn'), 'Sys delivery dlq churn');
      assert.equal(humanizeName('worker-account-exhausted:zclaude'), 'Worker account exhausted');
      assert.equal(humanizeName(''), 'Unnamed item');
      assert.equal(humanizeName('---'), 'Unnamed item');
      assert.equal(humanizeName('   '), 'Unnamed item');
      assert.equal(humanizeName('x'.repeat(200)).length, 50);
    });

    it('plainDate / plainDateFromIstDate', () => {
      assert.equal(plainDate('2026-09-28T12:00:00.000Z'), '28 Sep');
      assert.equal(plainDateFromIstDate('2026-09-28'), '28 Sep');
      assert.equal(plainDateFromIstDate('2026-01-05'), '5 Jan');
    });

    it('clampText', () => {
      assert.equal(clampText('short', 10), 'short');
      assert.equal(clampText('a very long string', 10), 'a very lo…');
      assert.equal(clampText('', 10), '');
    });

    it('sanitizeReasonExcerpt strips markdown, refs, hashes and telegram', () => {
      assert.equal(sanitizeReasonExcerpt('failed with vi-0123456789ab and config', 100), 'failed with and config');
      assert.equal(sanitizeReasonExcerpt('commit abc1234 failed', 100), 'commit failed');
      assert.equal(sanitizeReasonExcerpt('telegram failed', 100), 'the messaging channel failed');
      assert.equal(sanitizeReasonExcerpt('**bold** and `code`', 100), 'bold and code');
      assert.equal(sanitizeReasonExcerpt('', 100), 'no details recorded');
      assert.equal(sanitizeReasonExcerpt('   ', 100), 'no details recorded');
      assert.equal(sanitizeReasonExcerpt('x'.repeat(200), 20).length, 20);
    });
  });

  describe('outcome texts', () => {
    it('applied outcome texts match the frozen contract', () => {
      assert.equal(outcomeText('draft', 'install', { draft: 'weather' }), 'Installed the new skill Weather.');
      assert.equal(outcomeText('draft', 'install', { target: 'notifier' }), 'Applied the suggested fix to Notifier.');
      assert.equal(outcomeText('draft', 'discard', { draft: 'weather' }), 'Threw away the new skill Weather. It will not be suggested again.');
      assert.equal(outcomeText('draft', 'discard', { target: 'notifier' }), 'Threw away the suggested fix for Notifier. It will not be suggested again.');
      assert.equal(outcomeText('applied-change', 'keep', { target: 'reminders' }), 'Kept the change to Reminders.');
      assert.equal(outcomeText('applied-change', 'undo', { target: 'reminders' }), 'Undid the change to Reminders.');
      assert.equal(
        outcomeText('applied-change', 'undo', { target: 'reminders' }, { needsRestart: true }),
        'Undid the change to Reminders. It takes full effect after the next restart.',
      );
      assert.equal(outcomeText('subsystem', 'fix-tonight', { family: 'sys-delivery-dlq-churn' }), 'Approved a fix for "Replies failing to deliver and retrying". It will be tried tonight.');
      assert.equal(outcomeText('subsystem', 'not-now', { family: 'sys-delivery-dlq-churn' }), 'Left "Replies failing to deliver and retrying" alone. You will not be asked again for two weeks.');
      assert.equal(outcomeText('family', 'mute', { family: 'sys-complaint-open' }), 'Stopped alerts about "Complaints that are still open". They come back if it happens again.');
      assert.equal(outcomeText('family', 'keep-alerting', { family: 'sys-complaint-open' }), 'Alerts about "Complaints that are still open" will keep coming. You will not be asked again for a week.');
      assert.equal(outcomeText('cluster', 'mark-handled', {}), 'Marked your complaint as handled.');
      assert.equal(outcomeText('cluster', 'keep-tracking', {}), 'Still watching your complaint. You will not be asked again for a week.');
    });

    it('other outcome texts match the frozen contract', () => {
      assert.equal(alreadyDecidedText('Change to Reminders', 'pwa', '2026-09-28T12:00:00.000Z', 'Keep'), 'Change to Reminders: already decided in the app on 28 Sep (Keep).');
      assert.equal(alreadyDecidedText('Change to Reminders', 'telegram', '2026-09-28T12:00:00.000Z', 'Undo'), 'Change to Reminders: already decided in chat on 28 Sep (Undo).');
      assert.equal(notApplicableText('Change to Reminders', 'the change could not be found'), 'Change to Reminders: no longer applicable — the change could not be found.');
      assert.equal(refusedText('Change to Reminders'), 'Change to Reminders: this decision could not be verified, so nothing was changed.');
      assert.equal(failedText('Change to Reminders', 'something went wrong'), 'Change to Reminders: could not be done right now — something went wrong. It comes back in the next nightly review.');
      assert.equal(laterText('Change to Reminders'), 'Change to Reminders: left for later.');
      assert.equal(laterText('Change to Reminders', 'free text'), 'Change to Reminders: left for later — only the listed choices change anything.');
    });
  });

  describe('item labels', () => {
    it('match the frozen contract per kind', () => {
      assert.equal(itemLabel('applied-change', { target: 'reminders', name: 'reminders-fix' }), 'Change to Reminders');
      assert.equal(itemLabel('applied-change', { name: 'reminders-fix' }), 'Change to Reminders fix');
      assert.equal(itemLabel('draft', { name: 'weather' }), 'New skill: Weather');
      assert.equal(itemLabel('draft', { name: 'weather-fix', target: 'weather' }), 'Fix for Weather');
      assert.equal(itemLabel('subsystem', { family: 'sys-delivery-dlq-churn' }), 'Recurring problem: Replies failing to deliver and retrying');
      assert.equal(itemLabel('family', { family: 'sys-complaint-open' }), 'Alerts: Complaints that are still open');
      assert.equal(itemLabel('cluster', { complaintText: 'the answer did not help' }), 'Your complaint: "the answer did not help"');
      assert.equal(itemLabel('cluster', {}), 'Your complaint');
    });
  });
});
