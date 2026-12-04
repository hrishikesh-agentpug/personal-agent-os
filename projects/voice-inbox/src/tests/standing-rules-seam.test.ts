/**
 * Standing-rules injection seam (2026-11-12 worker-surface unification;
 * WP-04 profiles phase 2 — the seam's section is now COMPOSED).
 *
 * The operator's confirmed feedback rules used to ride ONLY the bot's prompt
 * (context.ts). The 2026-11-12 wave mirrored them into the PWA lane prompt
 * through pa's ONE renderer (`renderStandingRulesSection`, extracted verbatim
 * from the bot's inline loop) and the optional `standingRulesSection` seam on
 * `LaneExecutorPa` / `buildPwaPrompt`.
 *
 * WP-04 (2026-11-13): the seam's producer moved to pa's COMPOSED export
 * `standingRulesSectionFor` (feedback-rules.ts) — the standing rules PLUS the
 * attributed shared-allowlist section (the synced `shared-allowlist.json`
 * artifact). Both channels' production call sites call it; this file pins the
 * composed shape riding the seam verbatim.
 *
 * The red/green contract pinned here:
 * - seam ABSENT (or empty string) ⇒ the prompt is BYTE-IDENTICAL to the
 *   legacy §1.6 skeleton — no section, no blank-line drift;
 * - seam PRESENT ⇒ the section lands immediately BEFORE the `## Rules`
 *   block (rules read first);
 * - the section bytes come from pa's composed export — the 12-rule/1500-char
 *   caps of the standing half and the 20-line/2500-char caps of the shared
 *   half are the ONE implementation the bot uses too.
 *
 * Can-fail: built against the unwired lane-executor the compile fails (no
 * `standingRulesSection` on the input type) and, against a dist patched to
 * drop the section, the seam-present and byte-difference asserts go red. The
 * composed case fails on the pre-WP-04 producer (no `## Shared context`).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPwaPrompt } from '../lane-executor.js';
import { renderStandingRulesSection } from '../../../../pa/dist/src/lib/feedback-rules.js';
// @ts-ignore — WP-04 red-first accommodation: standingRulesSectionFor does not
// exist on pa/dist feedback-rules until WP-04 lands; TS2305 suppressed so the
// red run fails at runtime, not at compile time.
import { standingRulesSectionFor } from '../../../../pa/dist/src/lib/feedback-rules.js';

const BASE = {
  key: '0_5',
  laneName: 'Inbox lane',
  text: 'Do the thing.',
  rules: '- rule one\n- rule two',
  now: Date.parse('2026-11-12T10:00:00+05:30'),
};

describe('buildPwaPrompt — standing-rules seam (2026-11-12 unification)', () => {
  it('seam absent ⇒ prompt is byte-identical to the legacy §1.6 skeleton', () => {
    const prompt = buildPwaPrompt(BASE);
    assert.equal(
      prompt,
      'You are executing a turn in conversation lane "Inbox lane" (0_5) on the voice-inbox PWA channel.\n'
      + 'Today is 2026-11-12. Current time (IST): 10:00.\n\n'
      + '## Lane\n\n\n'
      + '## Your turn\n'
      + 'Do the thing.\n\n'
      + '## Rules\n'
      + '- rule one\n- rule two',
      'no standingRulesSection input ⇒ exactly the pre-seam bytes',
    );
    assert.ok(!prompt.includes('Standing rules'), 'no section without the seam');
  });

  it('seam present but empty string ⇒ prompt stays byte-identical', () => {
    const withEmpty = buildPwaPrompt({ ...BASE, standingRulesSection: '' });
    const without = buildPwaPrompt(BASE);
    assert.equal(withEmpty, without, "'' and absent are the same bytes (the red/green contract)");
  });

  it('seam present ⇒ the section lands immediately BEFORE the ## Rules block', () => {
    const section = renderStandingRulesSection([
      { text: 'Prefer concise replies.' },
      { text: 'Never invent data.' },
    ]);
    assert.ok(section.startsWith('\n## Standing rules\n'), 'renderer output keeps its section shape');
    const prompt = buildPwaPrompt({ ...BASE, standingRulesSection: section });
    const rulesIdx = prompt.indexOf('## Rules\n');
    const sectionIdx = prompt.indexOf('## Standing rules\n');
    assert.ok(sectionIdx > 0, 'section present');
    assert.ok(rulesIdx > sectionIdx, 'the standing rules read FIRST, before the worker-rules block');
    assert.ok(prompt.includes('- Prefer concise replies.'), 'rule text rides the section');
    // Byte shape: the section sits between the turn text and ## Rules.
    assert.ok(
      prompt.includes('Do the thing.\n\n' + section + '## Rules\n'),
      'the section is appended verbatim between ## Your turn and ## Rules',
    );
  });

  it('the renderer honors the 12-rule cap', () => {
    const rules = Array.from({ length: 20 }, (_, i) => ({ text: `rule ${String(i).padStart(2, '0')}` }));
    const section = renderStandingRulesSection(rules);
    assert.ok(!section.includes('- rule 12'), 'only the first 12 rules render (recency-first order preserved)');
    assert.ok(section.includes('- rule 11'), 'the 12th rule (index 11) renders');
    assert.ok(section.includes('(+8 older — pa rules list)'), 'overflow line names the remainder');
  });

  it('the renderer honors the 1500-char cumulative cap', () => {
    // 11 rules of 140 chars each fit (11 × 141 = 1551 > 1500 — the 11th
    // candidate breaches), so 10 render and the rest overflow.
    const long = 'x'.repeat(139); // '- ' + 139 = 141 chars per line, +1 newline = 142
    const rules = Array.from({ length: 15 }, () => ({ text: long }));
    const section = renderStandingRulesSection(rules);
    const bulletCount = section.split(`- ${long}`).length - 1;
    assert.equal(bulletCount, 10, '10 × 142 = 1420 ≤ 1500; the 11th (1562) breaches the cap');
    assert.ok(section.includes('(+5 older — pa rules list)'), 'overflow line counts the dropped rules');
  });

  it('the renderer returns empty string for zero rules (no section)', () => {
    assert.equal(renderStandingRulesSection([]), '');
  });
});

describe('the composed section (WP-04): shared-allowlist half rides the same seam', () => {
  it('standingRulesSectionFor output — standing + shared — lands verbatim before ## Rules', () => {
    // The production seam (channel-engine) now calls the COMPOSED export, so
    // a synced artifact in the home adds `## Shared context` after the
    // standing rules. This case exercises the real producer end to end and
    // pins the composition order on the seam.
    const dir = mkdtempSync(join(tmpdir(), 'vi-seam-wp04-'));
    const prev = process.env.PA_HOME;
    try {
      process.env.PA_HOME = dir;
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'feedback-rules.yaml'), `version: 1
rules:
  - id: r-a1b2c3d4e5f6
    key: a-rule
    text: "Prefer terse replies"
    scope: global
    status: active
    check: null
    origin: { thread_id: null, message_id: null, refId: null, ts: "2026-11-13T00:00:00.000Z", decision_ids: [] }
    created_at: "2026-11-13T00:00:00.000Z"
    superseded_by: null
`, 'utf8');
      writeFileSync(join(dir, 'shared-allowlist.json'), JSON.stringify({
        version: 1,
        synced_at: '2026-11-13T00:00:00.000Z',
        source: 'personal',
        identity: {},
        rules: ['shared rule from personal'],
      }), 'utf8');

      const section = standingRulesSectionFor({});
      assert.ok(section.includes('## Standing rules'), 'standing half present');
      assert.ok(section.includes('## Shared context (from personal'), 'shared half present + attributed');
      assert.ok(
        section.indexOf('## Standing rules') < section.indexOf('## Shared context'),
        'the shared section renders AFTER the standing rules',
      );
      const prompt = buildPwaPrompt({ ...BASE, standingRulesSection: section });
      assert.ok(prompt.includes('Do the thing.\n\n' + section + '## Rules\n'),
        'the composed section lands verbatim between the turn text and ## Rules');
      assert.ok(prompt.includes('- shared rule from personal'), 'shared rule text rides the seam');
    } finally {
      if (prev === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
