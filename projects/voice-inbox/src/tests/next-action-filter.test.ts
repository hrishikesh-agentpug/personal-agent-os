/**
 * next_action suppression predicates (waiting-band cleanup, 2026-09-23).
 * `isNextActionSuppressed` (read side — summarizeConversation) and
 * `isNoneLeadingNextAction` (write side — setConversationMeta, mirrored by the
 * python shared helper) driven by the audited-shape tables in
 * plans/2026-09-23-waiting-band-cleanup-SPEC.md: every enumerated string,
 * both directions, de-identified generalizations of the real corpus.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isNextActionSuppressed, isNoneLeadingNextAction } from '../ledger.js';

describe('isNextActionSuppressed — audited-shape table', () => {
  it('suppresses every none-leading audited shape', () => {
    const values = [
      'None.',
      'None',
      'Undefined.',
      'undefined — fixed in the running app',
      'null',
      'NULL.',
      'None -- no action needed unless you want the optional paths instrumented',
      'None — fix is verified in the running app; no further action needed.',
      'None needed unless something else shows up',
      'Nothing outstanding.',
      'Nothing needed from you — flag it again if a line is truly blank.',
      'No action needed - the retry picks it up once the file is free.',
      'N/A',
      'n/a.',
      'nil',
    ];
    for (const value of values) {
      assert.equal(isNextActionSuppressed(value), true, `isNextActionSuppressed(${JSON.stringify(value)})`);
      assert.equal(isNoneLeadingNextAction(value), true, `isNoneLeadingNextAction(${JSON.stringify(value)})`);
    }
  });

  it('suppresses every agent-ask audited shape (isNextActionSuppressed only)', () => {
    const values = [
      'Say push when you want the local commits shipped to origin',
      'Say go-ahead to commit the fix, or run the commit workflow yourself',
      'Say the word to commit and push this change',
      'Say go whenever you want it committed and pushed',
      'Run the commit/push skill whenever convenient to land this change; nothing else needed.',
      'Land the fix via the commit/push skill.',
      'Commit the change via the commit skill when satisfied; the app picks it up on next open.',
      'Get these code changes committed (the config change is already live).',
      'Get the toggle fix committed on its own.',
      'Review the staged changes and commit when satisfied.',
      'You: review the diff and commit/push when ready.',
      'You - decide if/when to explicitly trigger the build (it is ready whenever you say so).',
      'Trigger a fresh push attempt now that the blocking failure is fixed.',
      'Spawn a fix task for the typed-text path.',
      'Direct the backlog wave to diagnose why live drain passes record success while merging nothing.',
      'Decide whether to spec the cross-topic completion-push leg.',
      'Decide whether to have the unhealthy lane diagnosed.',
      'Awaiting operator decision on whether to spec the completion-push leg.',
      'Restart the voice-inbox server to pick up the fix.',
    ];
    for (const value of values) {
      assert.equal(isNextActionSuppressed(value), true, `isNextActionSuppressed(${JSON.stringify(value)})`);
      // Write-side normalization covers ONLY the none family — agent-asks keep
      // storing verbatim (the stored record stays honest; the read side
      // suppresses the actionable signal). Deliberate asymmetry, spec §3.
      assert.equal(isNoneLeadingNextAction(value), false, `isNoneLeadingNextAction(${JSON.stringify(value)})`);
    }
  });

  it('keeps real-life actions and decisions verbatim', () => {
    const values = [
      'Pick one of the two expo slots and carry photo ID.',
      'Call her doctor today; seek urgent care if fever or dehydration appear.',
      'File the registration form on the state portal.',
      'Tap the link to send the message.',
      'Initiate your monthly SIP and select Autopay.',
      'Decide whether the car budget can stretch, or go with the smaller model.',
      'Check the employer health policy and ask billing for exact pricing.',
      'Open the app to confirm the new layout looks right.',
      'Reopen the conversation and confirm it now reads correctly',
      'Refresh the page once or twice, or fully close and reopen the installed app.',
      'Answer the live question card; the next one appears after each answer',
      'Paste the draft into the form on your phone and submit; first decide whether to make the repo public.',
      'Review the new link and send it yourself.',
      'Confirm which fixes to implement.',
      'Review the backlog item and decide on the exemption question.',
      'Optional: confirm whether to extend the fallback timeout.',
      'Nothing urgent — cancel the mandate before it renews.',
    ];
    for (const value of values) {
      assert.equal(isNextActionSuppressed(value), false, `isNextActionSuppressed(${JSON.stringify(value)})`);
      assert.equal(isNoneLeadingNextAction(value), false, `isNoneLeadingNextAction(${JSON.stringify(value)})`);
    }
  });

  it('null, empty and whitespace input are not suppressed', () => {
    assert.equal(isNextActionSuppressed(null), false);
    assert.equal(isNextActionSuppressed(undefined), false);
    assert.equal(isNextActionSuppressed(''), false);
    assert.equal(isNextActionSuppressed('   '), false);
  });
});
