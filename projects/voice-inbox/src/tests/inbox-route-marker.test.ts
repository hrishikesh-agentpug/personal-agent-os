/**
 * The inbox route marker (unified routing brain phase E, spec §2.5): the
 * inbox entry is a placement trigger, never a worker prompt. IM-2 twins the
 * prefix with pa's route drain (the only reader that recognizes it).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { INBOX_ROUTE_MARKER_SUFFIX, buildInboxRouteMarkerText } from '../bridge-writer.js';
import { VOICE_INBOX_ENTRY_PREFIX } from '../../../../pa/dist/src/lib/route-queue-drain.js';

describe('inbox route marker', () => {
  it('IM-1: the marker is exactly "[Voice inbox task <id>] awaiting placement"', () => {
    assert.equal(INBOX_ROUTE_MARKER_SUFFIX, 'awaiting placement');
    assert.equal(buildInboxRouteMarkerText('vi-0123456789ab'), '[Voice inbox task vi-0123456789ab] awaiting placement');
  });

  it("IM-2: the marker starts with pa's VOICE_INBOX_ENTRY_PREFIX, so the route drain's gate sees it", () => {
    assert.ok(buildInboxRouteMarkerText('vi-0123456789ab').startsWith(VOICE_INBOX_ENTRY_PREFIX));
  });

  it('IM-3: the marker carries no request text and no instructions', () => {
    const text = buildInboxRouteMarkerText('vi-0123456789ab');
    for (const banned of ['route_task.py', 'Request:', 'Topics:', 'task_request.py', '--continues', 'Pick the best topic']) {
      assert.equal(text.includes(banned), false, banned);
    }
  });
});
