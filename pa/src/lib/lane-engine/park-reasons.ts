/**
 * Availability-park vocabulary — a zero-import leaf so the voice-inbox status
 * mapper can read it without pulling the executor or the thread store.
 */

/** Why a record was parked on the availability ladder (`unavailableParks`
 *  counts all three kinds; only the label differs). `wall` = no worker was
 *  available; `cap` = the per-model concurrency cap stayed full past the hold
 *  budget; `contention` = another dispatch still held the resource. */
export type ParkKind = 'wall' | 'cap' | 'contention';

/** Plain-register reason stamped on a cap-park's record (2026-11-04 WP-D): a
 *  hold-expired model-cap refusal parks the task, and the parked record's
 *  lastError names the busy slot in operator language — no machinery tokens. */
export const CAP_BUSY_PARK_REASON = 'The chosen helper was busy on other runs — the task will retry automatically';
/** Plain-register reason stamped on a contention-park's record (2026-11-11
 *  dispatch-self-adoption wave WL-3): a DDS-C concurrent-dispatch hold that
 *  expired with another dispatch still holding the resource parks the task,
 *  and the parked record's lastError names the busy thread in operator
 *  language — resource contention, never a worker fault. */
export const CONTENTION_PARK_REASON = 'Another job was still running on this thread — the task will retry automatically';
