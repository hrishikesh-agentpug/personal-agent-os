/**
 * `channels:` resolution (telegram-optional-channel program, W1 2026-09-25;
 * pwa-only posture per the telegram-elimination wave, SPEC § 2.3, 2026-11-14).
 *
 * 'pwa' is the ONLY live channel. `DEFAULT_CHANNELS` is the absent-block
 * default: mints land on pwa lanes, the pwa engine is on. A `telegram` request
 * or default REFUSES in resolveMintChannel (null — the caller falls back to
 * its bucket / exits 2); frozen `channel: 'telegram'` registry rows still
 * RESOLVE read-only elsewhere (topic-registry readers untouched).
 *
 * The legacy `telegram` row on ResolvedChannels was DELETED at WP-12 (bot
 * retirement) together with its last consumers (bot-mode's tombstoned
 * resolver, health's bot checks, verify-install's mode classification,
 * maintenance's bot-host note, reminder-resume-drain's mode gate, vi
 * server.ts's pairGateFn — now `pairGateOpen(config)`: closed whenever
 * Google SSO is configured; `pa pair` onboards on any install).
 *
 * Mint-channel resolution rule (unified with the route_task.py twin's edges,
 * WP-09 landing 2026-11-14 — the two must answer identically on every input):
 *   requested given:        resolved = requested
 *   requested absent:       resolved = 'pwa' when default_mint_channel is
 *                           absent or 'pwa'; REFUSED (null) for ANY other
 *                           value — 'telegram' AND garbage both refuse
 *                           (there is no other channel to fall back to)
 *   resolved !== 'pwa'  →   null
 *   pwa literally `enabled: false` → null (literal-false doctrine: absent
 *                           means enabled)
 *   otherwise               'pwa'
 *
 * `resolveMintChannel` reads the RAW parsed `channels:` block
 * (`ChannelsConfig`), not the normalized `ResolvedChannels` — feeding it the
 * normalized shape would lose the absent-vs-false distinction (verifier F3,
 * 2026-09-25). Pass `config.channels` as-is.
 */
import type { ChannelsConfig, TopicsConfig } from '../types.js';
import type { ConversationChannel, MintPolicy } from './topic-registry.js';
import { DEFAULT_MINT_POLICY } from './topic-registry.js';

export interface ResolvedChannels {
  default_mint_channel: ConversationChannel;
  pwa: { enabled: boolean; default_conversation?: string };
}

/** ABSENT `channels:` block normalizes to this — the telegram-elimination
 *  wave's framework contract change (SPEC § 2.3): pwa is the only channel,
 *  the engine is on, mints land on pwa lanes. (Pre-wave this defaulted
 *  telegram-on / pwa-off / mint-telegram; that zero-upgrade-change rule is
 *  deliberately retired by the wave.) */
export const DEFAULT_CHANNELS: ResolvedChannels = {
  default_mint_channel: 'pwa',
  pwa: { enabled: true },
};

export function resolveChannels(block?: ChannelsConfig): ResolvedChannels {
  return {
    default_mint_channel: block?.default_mint_channel === 'pwa'
      ? 'pwa'
      : DEFAULT_CHANNELS.default_mint_channel,
    pwa: {
      enabled: block?.pwa?.enabled ?? DEFAULT_CHANNELS.pwa.enabled,
      ...(block?.pwa?.default_conversation !== undefined
        ? { default_conversation: block.pwa.default_conversation }
        : {}),
    },
  };
}

/**
 * Resolve which channel a mint lands on — 'pwa' or REFUSED (null). Twin of
 * route_task.py's `resolve_mint_channel` (telegram-elimination wave,
 * 2026-11-14): a requested 'telegram' refuses, a configured
 * `default_mint_channel: telegram` (or any non-'pwa' value) refuses, an
 * absent default resolves 'pwa', and a literally-disabled pwa block refuses.
 * The demote-to-the-other-channel arm is DELETED — there is no other mint
 * channel to demote to. Frozen registry entries still resolve read-only
 * elsewhere; this helper never reads the registry.
 */
export function resolveMintChannel(
  requested: ConversationChannel | undefined,
  block: ChannelsConfig | undefined,
): ConversationChannel | null {
  const configured = block?.default_mint_channel;
  // `null` counts as ABSENT (the python twin's `in (None, 'pwa')`: an
  // explicit YAML null parses to null and resolves 'pwa', never refuses).
  const resolved: ConversationChannel | null = requested !== undefined
    ? requested
    : (configured == null || configured === 'pwa' ? 'pwa' : null);
  if (resolved !== 'pwa') return null;
  if (block?.pwa?.enabled === false) return null;
  return 'pwa';
}

// ---------------------------------------------------------------------------
// Mint policy (fixed-taxonomy wave, phase 4, 2026-09-26)
// ---------------------------------------------------------------------------

/** Async config-loader shape resolveMintPolicy needs — a structural subset
 *  of loadConfig's result, so tests can inject a stub without config.ts. */
export type MintPolicyConfigLoader = () => Promise<{ topics?: TopicsConfig } | undefined>;

let mintPolicyConfigLoader: MintPolicyConfigLoader | undefined;

/** Test seam: inject the config loader. `undefined` restores the default
 *  dynamic `import('../config.js')` (config.ts is heavy and throws when
 *  ~/.pa/config.yaml is absent — the seam keeps the policy unit-testable). */
export function setMintPolicyConfigLoader(fn: MintPolicyConfigLoader | undefined): void {
  mintPolicyConfigLoader = fn;
}

async function defaultMintPolicyConfigLoader(): Promise<{ topics?: TopicsConfig } | undefined> {
  const mod = await import('../config.js');
  return mod.loadConfig();
}

/**
 * Resolve `topics.mint_policy` (phase 4, §4.3). An EXPLICIT `block` wins —
 * an invalid value falls to the default, never throws. With no block, the
 * config loads (injected seam, else the real loadConfig); an absent field,
 * an unreadable/missing config.yaml — ANY load failure — yields the safe
 * default 'fixed' (OQ3: fixed everywhere, including an install that never
 * ran setup-topics).
 */
export async function resolveMintPolicy(block?: TopicsConfig | null): Promise<MintPolicy> {
  if (block !== undefined && block !== null) {
    return block.mint_policy === 'open' ? 'open' : DEFAULT_MINT_POLICY;
  }
  try {
    const cfg = await (mintPolicyConfigLoader ?? defaultMintPolicyConfigLoader)();
    return cfg?.topics?.mint_policy === 'open' ? 'open' : DEFAULT_MINT_POLICY;
  } catch {
    return DEFAULT_MINT_POLICY;
  }
}
