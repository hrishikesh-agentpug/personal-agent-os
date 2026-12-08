// WP-13b (build-spec 2.12): every page subject of the release flow must stay a page, i.e. none of them
// may match a log-only family of alert-demotion.ts. The subject builders are the ones the flow uses.
import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isLogOnlyAlertFamily } from '../src/lib/alert-demotion.js';
import { FLOW_SUBJECTS } from '../src/lib/flow/detectors.js';

const CASES: Array<[string, string, RegExp]> = [
  ['stopped', FLOW_SUBJECTS.stopped('red-after-fixes'), /^Nightly release stopped: red-after-fixes$/],
  ['skipped two nights', FLOW_SUBJECTS.skipped2('gh-unavailable'), /^Nightly release skipped two nights: gh-unavailable$/],
  ['queued 24 hours', FLOW_SUBJECTS.queued24('approval/mac/20261205T100000Z'), /^Publication waiting over 24 hours: approval\/mac\/20261205T100000Z$/],
  ['alarm', FLOW_SUBJECTS.alarm('off-host heartbeat-stale'), /^Release flow alarm: off-host heartbeat-stale$/],
  ['alarm disk', FLOW_SUBJECTS.disk(8, 'mac'), /^Release flow alarm: disk below 8 GiB on mac$/],
  ['unexplained', FLOW_SUBJECTS.unexplained('refs/heads/merge'), /^Public branch moved outside the flow: refs\/heads\/merge$/],
  ['rulesets', FLOW_SUBJECTS.rulesets('differ:merge.rules'), /^Public repo rules changed: differ:merge\.rules$/],
  ['morning note', FLOW_SUBJECTS.morning(2), /^Release flow morning note: 2 item\(s\)$/],
];

describe('flow alert subjects (2.12)', () => {
  for (const [name, subject, shape] of CASES) {
    it(`${name} keeps the 2.12 shape and stays a page`, () => {
      assert.match(subject, shape);
      assert.equal(isLogOnlyAlertFamily(subject), false, `${subject} is demoted to log-only`);
    });
  }

  it('the check can fail: a demoted family is recognised as demoted', () => {
    assert.equal(isLogOnlyAlertFamily('Maintenance job failed: flow-watch'), true);
    assert.equal(isLogOnlyAlertFamily('Lane silent · release flow'), true);
  });
});
