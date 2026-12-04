/**
 * PWA lane thread-record helpers (unified routing brain phase D, spec §5).
 * Pure, no I/O. The voice-inbox package keeps its own lane resource grammar
 * (projects/voice-inbox/src/channel-engine-lanes.ts); pa never imports it.
 */

/** T5: a pwa record's title. */
export function laneTurnTitle(qId: string | undefined): string {
  return `Lane turn ${qId ?? ''}`.trim().slice(0, 80);
}
