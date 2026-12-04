/**
 * Voice-inbox routing config (2026-09-17) — pa's raw reader of the config.yaml
 * fields the voice-inbox placement path reads: voice_inbox.inbox_topic /
 * default_topic, voice_inbox_fallback.keyword_topics and model_router's PWA
 * intake fields (block present = the brain decides).
 * No PaConfig schema: the fallback job has read these blocks raw since AI-214,
 * and the route drains read them the same way. voice_inbox_routing (TypeSafe
 * typed routing) is ignored here without a warning. Also the ONE default-topic
 * resolver: env PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC, then
 * voice_inbox.default_topic, then thread 0 of the inbox chat. (The
 * 'telegram-default' rung — channels.telegram.default_conversation, 2026-10-27
 * operator directive — died with the bot at WP-12.)
 * (voice_inbox.filing_placement is deliberately NOT listed: phase C K-C5 gives it
 * no TS field — C11's python `read_filing_placement` is its only reader, and C's
 * reader test pins this TS reader as IGNORING the key.)
 */
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { configPath } from '../paths.js';
import type { ChannelsConfig } from '../types.js';

export const TOPIC_KEY_RE = /^-?\d+_\d+$/;

export interface VoiceInboxRoutingFileConfig {
  inboxTopic?: string;
  keywordTopics: Record<string, string>;
  defaultTopic?: string;
  /** AI-431 SR-WPB (`voice_inbox.steer_resume`); set only for a boolean value
   *  (absent/non-boolean = unset, which `readSteerResumeCached` reads as ON
   *  since follow-ups v2). Read by `readSteerResumeCached`; the pwa
   *  steer arm's only consumer. Twin: projects/voice-inbox/src/config.ts
   *  (ONE reader each — no python twin). */
  steerResume?: boolean;
  /** K1: set to 'live' whenever the `model_router` block is a mapping (the
   *  brain decides placement on the voice-inbox route drain); absent = no
   *  router block, no brain intake. */
  pwaBrain?: 'live';
  /** Phase C (K-C1/K-C3): the backup judge's budget — set under the same
   *  condition as `pwaBrain`; `timeoutMs` is
   *  `model_router.ladder.judge_fallback.timeout_ms` when 5000..600000, else
   *  90000. The typed-route drain derives its attempt deadline and hold from it. */
  judgeFallback?: { timeoutMs: number };
  /** The raw `channels:` block, verbatim (same read convention as
   *  readFallbackAppConfig's channels field). Omitted when absent/malformed.
   *  (It once fed resolveVoiceInboxDefaultTopic's 'telegram-default' rung;
   *  since WP-12 it is carried raw for parity only — this reader never
   *  interprets it, and no resolver consumes it.) */
  channels?: ChannelsConfig;
}

/** Fail-soft: a missing or unparsable file yields `{ keywordTopics: {} }`.
 *  Unset fields are OMITTED (never undefined-valued). */
export function readVoiceInboxRoutingFileConfig(path: string = configPath()): VoiceInboxRoutingFileConfig {
  try {
    const parsed = parseYaml(readFileSync(path, 'utf8')) ?? {};
    const out: VoiceInboxRoutingFileConfig = { keywordTopics: {} };
    const inboxTopic = parsed?.voice_inbox?.inbox_topic;
    if (typeof inboxTopic === 'string') out.inboxTopic = inboxTopic;
    const defaultTopic = parsed?.voice_inbox?.default_topic;
    if (typeof defaultTopic === 'string' && TOPIC_KEY_RE.test(defaultTopic.trim())) out.defaultTopic = defaultTopic.trim();
    const rawTable = parsed?.voice_inbox_fallback?.keyword_topics;
    if (rawTable && typeof rawTable === 'object') {
      for (const [keyword, topic] of Object.entries(rawTable as Record<string, unknown>)) {
        if (typeof topic === 'string' && TOPIC_KEY_RE.test(topic)) {
          out.keywordTopics[String(keyword).toLowerCase()] = topic;
        }
      }
    }
    const steerResume = parsed?.voice_inbox?.steer_resume;
    if (typeof steerResume === 'boolean') out.steerResume = steerResume;
    const routerRaw = parsed?.model_router;
    if (routerRaw && typeof routerRaw === 'object' && !Array.isArray(routerRaw)) {
      out.pwaBrain = 'live';
      const judgeRaw = routerRaw.ladder?.judge_fallback;
      const t = judgeRaw && typeof judgeRaw === 'object' ? Number(judgeRaw.timeout_ms) : NaN;
      out.judgeFallback = { timeoutMs: Number.isFinite(t) && t >= 5000 && t <= 600000 ? t : 90000 };
    }
    const channels = parsed?.channels;
    if (channels && typeof channels === 'object' && !Array.isArray(channels)) {
      out.channels = channels as ChannelsConfig;
    }
    return out;
  } catch {
    return { keywordTopics: {} };
  }
}

export type DefaultTopicSource = 'env' | 'config' | 'inbox-chat';

/** The one default-topic resolver. undefined only when nothing resolves.
 *  (The 'telegram-default' rung died with the bot at WP-12: ResolvedChannels
 *  no longer carries a telegram row to consult.) */
export function resolveVoiceInboxDefaultTopic(input: {
  inboxTopic?: string;
  configDefault?: string;
  env?: NodeJS.ProcessEnv;
}): { topic: string; source: DefaultTopicSource } | undefined {
  const env = input.env ?? process.env;
  const fromEnv = env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC?.trim();
  if (fromEnv && TOPIC_KEY_RE.test(fromEnv)) return { topic: fromEnv, source: 'env' };
  const fromConfig = input.configDefault?.trim();
  if (fromConfig && TOPIC_KEY_RE.test(fromConfig)) return { topic: fromConfig, source: 'config' };
  const match = input.inboxTopic ? /^(-?\d+)_\d+$/.exec(input.inboxTopic) : null;
  if (match) return { topic: `${match[1]}_0`, source: 'inbox-chat' };
  return undefined;
}

export const STEER_RESUME_CACHE_MS = 5_000;
let steerResumeCache: { atMs: number; value: boolean } | undefined;

/** AI-431 SR-WPB (`voice_inbox.steer_resume`) behind a 5 s cache —
 *  the pwa steer arm consults it on every steer turn. DEFAULT ON since
 *  follow-ups v2 (2026-11-15, operator decision: a redirect continues the
 *  same CLI thread instead of restarting it): absent or non-boolean key ⇒
 *  true; only an explicit `false` restores the old cancel arm. Never throws
 *  (the file reader is fail-soft). */
export function readSteerResumeCached(nowMs: number = Date.now(), path?: string): boolean {
  if (steerResumeCache === undefined || nowMs - steerResumeCache.atMs >= STEER_RESUME_CACHE_MS) {
    const cfg = path === undefined ? readVoiceInboxRoutingFileConfig() : readVoiceInboxRoutingFileConfig(path);
    steerResumeCache = { atMs: nowMs, value: cfg.steerResume !== false };
  }
  return steerResumeCache.value;
}

/** Test seam — drop the steer-resume cache. */
export function _resetSteerResumeCacheForTest(): void {
  steerResumeCache = undefined;
}
