/**
 * Bot-mode module — POST-EXCISION posture (telegram-elimination wave,
 * SPEC § 2.3, 2026-11-15).
 *
 * `channelSecretRequirements()` is the ONE secrets matrix: `pa health`
 * checkSecrets consumes it — never a hand-copied table. It is MODE-LESS and
 * carries exactly one row: PA_OPERATOR_USER_ID, the operator principal
 * behind pairing exchange and `pa pair` mints.
 *
 * `resolveBotMode`/`BotMode` and the legacy telegram row on ResolvedChannels
 * were DELETED at WP-12 (bot retirement): the last consumers — health's
 * bot-process/log checks, verify-install's D4 mode classification,
 * maintenance's bot-host note, reminder-resume-drain's mode gate, vi
 * server.ts's pairGateFn (now `pairGateOpen(config)`, closed whenever SSO is
 * configured) and the
 * bot tree itself — died in the same edit. The module name survives as the
 * secrets matrix's home.
 */

export interface ChannelSecretRequirement {
  name: string;
  required: boolean;
  why: string;
}

/** The post-excision matrix: exactly the operator principal. TELEGRAM_* rows
 *  died with the telegram channel (WP-06); every gate that consumed the
 *  mode-keyed matrix consumes this row verbatim. */
export function channelSecretRequirements(): ReadonlyArray<ChannelSecretRequirement> {
  return [
    { name: 'PA_OPERATOR_USER_ID', required: true, why: 'the operator principal — pairing exchange and `pa pair` mints' },
  ];
}
