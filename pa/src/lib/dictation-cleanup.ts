/**
 * Dictation cleanup (dictation-cleanup-v2, 2026-11-05; point-wise fix 2026-11-06;
 * NN1 v2 name-normalizer lane 2026-11-13).
 *
 * Jev-gated cleanup pass for raw speech-to-text transcripts. The gate
 * decides whether cleanup is needed; if yes, one cleanup pass runs via
 * Groq openai/gpt-oss-20b (reasoning_effort 'low'; replaced the design page's llama-3.1-8b-instant, retired by Groq before launch — same cheapest/fastest intent, verified live 2026-11-05). Raw text is ALWAYS kept — any gate/cleanup
 * failure or timeout delivers the raw text unchanged.
 *
 * NN1 v2 (2026-11-13): when pa/data/name_corpus.json is present and fresh, the
 * gate call gains a second `namefit` CHOICE question (same call, same timeout
 * budget) and the cleanup prompt gains the canonical-names paragraph. On the
 * gate-no path a confident namefit answer triggers ONE mechanical whole-word
 * replacement (recorded in the note as `namefit`) — no rewrite pass. A
 * missing/malformed/stale corpus disables every namefit behavior.
 */

import { log } from './log.js';
import { loadSecrets } from '../secrets.js';
import { stripDictationDeliveryPrefix } from './dictation-records.js';
import { repoRootFromModule } from './git-root.js';
import { paHome } from '../paths.js';
import type { TypeSafeCriterionDetail, TypeSafeQuestion } from './typesafe-client.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DictationCleanupNote {
  v: 1;
  decided_by: 'off' | 'no-key' | 'always' | 'jev' | 'gate-failed' | 'gate-no' | 'names-only' | 'cleanup-failed' | 'sanity' | 'cleaned' | 'marker';
  raw_chars: number;
  chars_out: number;
  jev_noul?: number;
  threshold: number;
  ms_gate?: number;
  ms_cleanup?: number;
  model?: string;
  reason?: string;
  marker?: boolean;
  /**
   * NN1 v2 name-normalizer (2026-11-13): set ONLY on the gate-no path when the
   * gate call's `namefit` answer paired a transcript token with a canonical
   * corpus term at confidence >= DICTATION_NAMEFIT_THRESHOLD and the token was
   * mechanically replaced in the delivered text. Additive optional field —
   * every consumer reads only `decided_by` and the note serializes via
   * JSON.stringify, so no schema bump.
   */
  namefit?: { token: string; canonical: string; confidence: number };
}

export interface DictationCleanupOutcome {
  deliveredText: string;
  note: DictationCleanupNote;
}

/**
 * Flow a cleaned dictation into prose paragraphs (2026-11-06). The cleanup model
 * sometimes emits one sentence per line (single \n) on short dictations, which
 * renders in chat apps as a point-wise list (operator report 2026-11-06,
 * dic-7142fbbc0290). Mechanical rule, no inference:
 * - normalize \r\n to \n
 * - a line whose trim starts with a list marker ("- ", "* ", "•", "1. ", "1) ",
 *   also "+ ") marks a genuine list -> return the text UNCHANGED
 * - otherwise, within blocks separated by a blank line, join consecutive lines
 *   with a single space (each line trim()-ed first); blank-line paragraph
 *   breaks are preserved as exactly "\n\n"; result trim()-ed.
 * A text with no newlines is returned unchanged (trim only).
 */
export function flowDictationLines(text: string): string {
  // Normalize CRLF to LF
  const normalized = text.replace(/\r\n/g, '\n');
  
  // Check for list markers - if any line starts with a list marker, return unchanged
  const listMarkerRegex = /^\s*(?:[-*+•]\s|\d+[.)]\s)/;
  const lines = normalized.split('\n');
  for (const line of lines) {
    if (listMarkerRegex.test(line.trim())) {
      return normalized;
    }
  }
  
  // Split on blank lines (2+ newlines) to preserve paragraph breaks
  const blocks = normalized.split(/\n{2,}/);
  
  const flowedBlocks = blocks.map(block => {
    // Split block into lines, trim each, filter empty lines at edges
    const blockLines = block.split('\n').map(l => l.trim());
    // Drop leading/trailing empty lines within block
    let start = 0;
    while (start < blockLines.length && blockLines[start] === '') start++;
    let end = blockLines.length - 1;
    while (end >= start && blockLines[end] === '') end--;
    const contentLines = blockLines.slice(start, end + 1);
    return contentLines.join(' ');
  });
  
  return flowedBlocks.join('\n\n').trim();
}

const MODULE = 'dictation-cleanup';

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseEnvNumber(env: Record<string, string | undefined>, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined) return def;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : def;
}

function parseEnvThreshold(env: Record<string, string | undefined>, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined) return def;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : def;
}

function isKillSwitchOn(env: Record<string, string | undefined>): boolean {
  const val = env['DICTATION_CLEANUP']?.trim().toLowerCase();
  return val === 'off' || val === '0' || val === 'false';
}

// ---------------------------------------------------------------------------
// NN1 v2 name-normalizer (2026-11-13). Canonical-term corpus + namefit.
// Corpus file: <repo-root>/pa/data/name_corpus.json, generated by
// projects/voice-inbox/scripts/generate_name_corpus.py (committed; deterministic).
// Missing/empty/malformed/stale(>30d) -> empty list -> every namefit behavior
// is skipped and the module behaves EXACTLY as before this block.
// ---------------------------------------------------------------------------

const NAME_CORPUS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Minimum confidence for a namefit choice answer to be applied. Measured
 * 2026-11-24: a TRUE heavy garble (qorvila -> Qorvandia, junk-free options)
 * answers at Jev probability 0.84 but confidence 0.68 — the old 0.75 rejected
 * a repair the model itself called 84%-likely. 0.60 accepts it; junk-free
 * proposals (the 0.50 floor + per-token top-2) keep the three-gate defense:
 * similarity >= 0.5, the Jev's judgment, and this threshold.
 */
const NAMEFIT_DEFAULT_THRESHOLD = 0.60;
const NAMEFIT_SHORTLIST_CAP = 8;
/**
 * Minimum Levenshtein similarity for a (token, canonical) pair to be PROPOSED
 * as an answer option. Measured 2026-11-24 on the grown corpus (80+ names):
 * the old permissive 0.35 floor paired ordinary words with short names
 * (mail -> Xailorvu 0.375, mail -> Kailvo 0.50 …) —
 * 17 pairings for a 48-char transcript, over the 16 cap, which silently
 * disabled the namefit question. The floor now cuts that ordinary-word junk:
 * genuine garbles measured >= 0.55 (qorvila/qorvandia 0.556,
 * dusajni/dusnevi 0.571, qorandia/qorvandia 0.889, onkavia/onyva 0.571).
 * Whether a proposed pairing is a REAL misrendering is still the model's
 * judgment, gated by DICTATION_NAMEFIT_THRESHOLD.
 */
const NAMEFIT_PAIR_PROPOSAL_FLOOR = 0.50;
/**
 * Per shortlist token, only the TOP 2 candidate pairings (by similarity) are
 * proposed, so the total is bounded at 2 x NAMEFIT_SHORTLIST_CAP = 16 by
 * construction.
 */
const NAMEFIT_MAX_PAIRINGS_PER_TOKEN = 2;
/** More proposed pairings than this -> too ambiguous, namefit skipped entirely.
 *  Hard backstop only — per-token top-2 already bounds the total at 16. */
const NAMEFIT_MAX_PAIRINGS = 16;
/** Option-key format carrying BOTH sides of the pairing in one choice answer
 *  (typesafe-client's choice answers return the option key + a confidence). */
const NAMEFIT_PAIR_SEPARATOR = ' -> ';
/** The 'none' option is reserved on the namefit choice question as the abstain answer. */
const NAMEFIT_NONE_OPTION = 'none';

/**
 * Parse the corpus file text into canonical names. Pure so tests can feed
 * malformed/stale payloads without touching the real data file. Any defect
 * (bad JSON, wrong version, missing/invalid generated_at, stale >30d, empty
 * or non-string names) yields [] — the "behave exactly as today" contract.
 */
export function parseNameCorpus(text: string, nowMs: number): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const obj = parsed as { v?: unknown; generated_at?: unknown; names?: unknown };
  if (obj.v !== 1 || !Array.isArray(obj.names)) return [];
  const names = obj.names
    .filter((n): n is string => typeof n === 'string')
    .map((n) => n.trim())
    .filter((n) => n.length > 0);
  if (names.length === 0) return [];
  const generatedAt = Date.parse(typeof obj.generated_at === 'string' ? obj.generated_at : '');
  if (!Number.isFinite(generatedAt)) return [];
  if (nowMs - generatedAt > NAME_CORPUS_MAX_AGE_MS) return [];
  return names;
}

let nameCorpusCache: string[] | undefined;
let nameCorpusEmptyWarned = false;

/**
 * Lazy module-level corpus cache over the CASE-INSENSITIVE UNION of the
 * machine-local corpus (`<paHome>/data/name_corpus.json`, checked FIRST so its
 * spelling wins a collision) and the repo-shared corpus
 * (`<repo>/pa/data/name_corpus.json`). Each file is parsed with the existing
 * `parseNameCorpus` (same 30-day staleness rule); a missing or malformed file
 * just contributes nothing. Repo root resolved from THIS module's own location
 * (the pa/src/lib convention — repoRootFromModule(__filename); pa compiles to
 * CommonJS so import.meta is not available, see git-root.ts), so the built CLI
 * in pa/dist/src/lib/ finds pa/data/name_corpus.json too.
 * Never throws: any read/parse failure yields [] (legacy behavior). When the
 * union is empty, a single plain warn (once per process) names both paths —
 * an empty list silently disables every name-grounding behavior, so that
 * state must not also be silent in the logs.
 */
export async function loadDictationNameCorpus(): Promise<string[]> {
  if (nameCorpusCache) return nameCorpusCache;
  let repoPath: string | undefined;
  try {
    const repoRoot = await repoRootFromModule(__filename);
    repoPath = join(repoRoot, 'pa', 'data', 'name_corpus.json');
  } catch {
    repoPath = undefined;
  }
  const homePath = join(paHome(), 'data', 'name_corpus.json');
  const seen = new Set<string>();
  const names: string[] = [];
  for (const path of [homePath, ...(repoPath ? [repoPath] : [])]) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue; // missing/unreadable source — the other source still counts
    }
    for (const name of parseNameCorpus(text, Date.now())) {
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(name);
    }
  }
  if (names.length === 0 && !nameCorpusEmptyWarned) {
    nameCorpusEmptyWarned = true;
    log(
      'warn',
      MODULE,
      'dictation name corpus is empty; name grounding is off '
        + `(looked for name_corpus.json at ${homePath} and ${repoPath ?? '(repo root unresolved)'})`
    );
  }
  nameCorpusCache = names;
  return names;
}

/**
 * Shortlist of transcript tokens eligible for namefit questioning: alphabetic,
 * >=4 chars, not common English words, first N in transcript order, deduped
 * case-insensitively. Hyphenated compounds ("Z-Cloud") are extracted as ONE
 * token — the alternation tries the compound branch first at each position, so
 * a split garble is questionable/replacable as a whole instead of matching
 * only its tail ("Cloud"). Mechanical — no inference.
 */
export function nameFitShortlist(text: string): string[] {
  const common = new Set<string>([
    'able', 'about', 'above', 'after', 'again', 'against', 'almost', 'alone', 'along',
    'already', 'also', 'although', 'always', 'another', 'anything', 'around', 'because',
    'before', 'behind', 'below', 'between', 'both', 'call', 'came', 'come', 'could',
    'does', 'done', 'down', 'during', 'each', 'even', 'every', 'first', 'from', 'gave',
    'give', 'going', 'good', 'great', 'group', 'hand', 'have', 'help', 'here', 'high',
    'hold', 'home', 'hour', 'into', 'just', 'keep', 'kind', 'know', 'large', 'last',
    'later', 'least', 'leave', 'left', 'life', 'like', 'line', 'list', 'little', 'live',
    'long', 'look', 'made', 'make', 'many', 'might', 'more', 'most', 'move', 'much',
    'must', 'name', 'need', 'never', 'next', 'night', 'none', 'only', 'once', 'open',
    'over', 'part', 'place', 'point', 'same', 'said', 'school', 'seem', 'should',
    'show', 'side', 'since', 'small', 'some', 'something', 'soon', 'still', 'such',
    'sure', 'take', 'tell', 'than', 'that', 'their', 'them', 'then', 'there', 'these',
    'they', 'thing', 'think', 'this', 'those', 'through', 'time', 'today', 'together',
    'told', 'took', 'turn', 'under', 'until', 'upon', 'used', 'very', 'want', 'well',
    'went', 'were', 'what', 'when', 'where', 'which', 'while', 'will', 'with',
    'without', 'word', 'work', 'world', 'would', 'year', 'years', 'your',
  ]);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.match(/[A-Za-z]+(?:-[A-Za-z]+)+|[A-Za-z]{4,}/g) ?? []) {
    const key = match.toLowerCase();
    if (seen.has(key) || common.has(key)) continue;
    seen.add(key);
    out.push(match);
    if (out.length >= NAMEFIT_SHORTLIST_CAP) break;
  }
  return out;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 1;
  return 1 - levenshtein(a, b) / longest;
}

/**
 * Propose candidate (token -> canonical) option keys for the namefit question:
 * every shortlist token paired with every corpus term (multi-word terms also
 * per word) whose case-insensitive Levenshtein similarity clears the
 * proposal floor, skipping tokens already spelled canonically. Per token only
 * the TOP 2 pairings by similarity are kept, which bounds the total at
 * 2 x NAMEFIT_SHORTLIST_CAP = 16 by construction; NAMEFIT_MAX_PAIRINGS stays
 * as a hard backstop. Mechanical — no inference; the MODEL decides which
 * proposal is a real misrendering. Returns null when there is nothing
 * plausible (or too much — over NAMEFIT_MAX_PAIRINGS), in which case the
 * namefit question is skipped entirely.
 */
export function nameFitPairOptions(tokens: string[], names: string[]): string[] | null {
  const out: string[] = [];
  for (const token of tokens) {
    const t = token.toLowerCase();
    const candidates: { name: string; sim: number }[] = [];
    for (const name of names) {
      let best = 0;
      for (const part of [name, ...name.split(/\s+/)]) {
        const p = part.toLowerCase();
        if (p === t) continue;
        const sim = similarity(t, p);
        if (sim > best) best = sim;
      }
      if (best >= NAMEFIT_PAIR_PROPOSAL_FLOOR) candidates.push({ name, sim: best });
    }
    candidates.sort((a, b) => b.sim - a.sim);
    for (const c of candidates.slice(0, NAMEFIT_MAX_PAIRINGS_PER_TOKEN)) {
      out.push(`${token}${NAMEFIT_PAIR_SEPARATOR}${c.name}`);
    }
  }
  if (out.length === 0 || out.length > NAMEFIT_MAX_PAIRINGS) return null;
  return out;
}

/**
 * Parse a namefit choice answer into a replacement instruction. The answer is
 * a proposed pairing key ("<token> -> <canonical>") chosen by the model, plus
 * its confidence. Returns null for the 'none' abstain answer, malformed keys,
 * or a self-pairing — in which case no replacement happens.
 */
export function resolveNameFit(
  choice: string,
  confidence: number
): { token: string; canonical: string; confidence: number } | null {
  const key = choice.trim();
  if (key.toLowerCase() === NAMEFIT_NONE_OPTION) return null;
  const idx = key.indexOf(NAMEFIT_PAIR_SEPARATOR);
  if (idx <= 0) return null;
  const token = key.slice(0, idx).trim();
  const canonical = key.slice(idx + NAMEFIT_PAIR_SEPARATOR.length).trim();
  if (!token || !canonical) return null;
  if (token.toLowerCase() === canonical.toLowerCase()) return null;
  return { token, canonical, confidence };
}

/**
 * Mechanically replace whole-word, case-insensitive occurrences of the
 * transcript token with the canonical spelling. The token may be a hyphenated
 * compound ("Z-Cloud"), so every regex special — including `-`, which is
 * literal outside classes but escaped anyway — is escaped before building the
 * pattern. Possessives keep their 's ("onkavia's" -> "Onyva's",
 * "Z-Cloud's" -> "zclaude's"); nothing else changes — no rewrite pass runs.
 */
export function applyNameFit(text: string, token: string, canonical: string): string {
  const escaped = token.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  // Whole word only; an optional possessive 's is allowed and preserved.
  const re = new RegExp(`\\b${escaped}(?:'s)?\\b`, 'gi');
  return text.replace(re, (m) => (m.toLowerCase().endsWith("'s") ? `${canonical}'s` : canonical));
}

/**
 * Spoken meta-instruction marker. "Formatting: <instructions> Content: <dictation>"
 * (spoken as the words "formatting" and "content", optionally with a colon — speech-to-text
 * usually transcribes the colons). Mechanical split: no inference.
 * Returns null when the marker is absent or malformed (fall back to normal handling).
 */
export function splitMetaInstruction(input: string):
  { instructionText: string; contentText: string } | null {
  // Leading marker: must match at the very start of the stripped input
  const markerMatch = input.match(/^\s*formatting\s*[:\-]?\s*/i);
  if (!markerMatch) {
    return null;
  }
  const afterMarker = input.slice(markerMatch[0].length);
  // Content separator: the FIRST match of /\bcontent\s*[:\-]?\s/i AFTER the marker
  // Must be "Content:" or "Content-" followed by whitespace, not just the word "content"
  const contentMatch = afterMarker.match(/\bcontent\s*[:\-]\s/i);
  if (!contentMatch || contentMatch.index === undefined) {
    return null;
  }
  const instructionText = afterMarker.slice(0, contentMatch.index).trim();
  const contentText = afterMarker.slice(contentMatch.index + contentMatch[0].length).trim();
  if (!instructionText || !contentText) {
    return null;
  }
  return { instructionText, contentText };
}

const GATE_INSTRUCTIONS = `This is a raw speech-to-text transcript. It needs a cleanup pass if it shows run-on sentences without punctuation, missing capitalization, filler words or false starts, repetition or duplicated points, disorganized points that would read better in a logical order or as short paragraphs, or a stray preamble at the start that is not real content (like a leading "message" or a meaningless fragment). Short plain commands or text that already reads cleanly and concisely does not. Does this transcript need a cleanup pass?`;

const CLEANUP_SYSTEM = `You rewrite raw speech-to-text into clear, easy-to-read writing.
- Shape the text for easy reading on a phone: sentences that belong together flow in ONE paragraph; start a new paragraph, separated by a blank line, only when the topic genuinely changes; NEVER put every sentence on its own line; keep paragraphs at most 2-3 short lines; no wall of text.
- Write plain flowing prose by default. Use a list ONLY when the speaker explicitly asked for one, or the content is genuinely a spoken enumeration AND the destination formatting rules below allow lists: "- " bullets, or "1. " numbers when order or count matters, each item short and on its own line.
- Lead with the main point: put the one thing the reader must do, answer or know early, and the reason or detail after it.
- Keep the speaker's own voice: informal and conversational by default, the way they actually talked. Do not stiffen it into formal business writing.
- Keep the speaker's own tone and energy: their voice, phrasing habits and level of formality, as much as possible while making it easy to read. Do not flatten, stiffen or embellish it.
- Remove duplicated or repeated points, filler words, false starts and verbal tics.
- Put the content into its natural logical order so it is easy to follow.
- Use short, straightforward sentences.
- Remove any stray preamble at the start that is not real content (for example a leading word like "message" or a fragment like "history is on" that the speech-to-text produced before the actual dictation began). If what remains after removing it is empty, return the empty result.
- If the transcript contains an explicit instruction from the speaker about format or style (for example "make this a bullet list", "write this formally", "keep it short"), follow that instruction and leave the instruction itself out of the output.
- NEVER change the meaning, add content, translate, or alter names, numbers or amounts. Keep every distinct fact from the original.
- Answer in the same language as the transcript.
- Output ONLY the rewritten text, no commentary.`;

/**
 * Per-destination formatting profiles (2026-11-06 v2). The phone captures the
 * foreground package at mic-press and uploads it as `target_app`; the matching
 * profile is appended to the system message so one cleanup pass shapes the
 * output for the app the text will land in. A missing or unknown app takes the
 * DEFAULT profile — never worse than the pre-profile behaviour, and strictly
 * the safest (no formatting symbols at all).
 *
 * Known apps that natively render typed markup (5 families): WhatsApp, Telegram,
 * Signal, Slack, Google Chat. All others fall to DEFAULT.
 */
const WHATSAPP_PROFILE = "The text is being dictated into WhatsApp. WhatsApp renders *bold*, _italic_ and ~strikethrough~ and shows anything else literally. Prefer plain standard text; you may use *bold* or _italic_ sparingly for a word the speaker clearly stressed. Never use markdown WhatsApp does not render (no #, no backticks, no square brackets, no > quotes). No bullet lists unless the speaker explicitly asked for one. Separate paragraphs with a blank line.";

export const DICTATION_APP_PROFILES: Record<string, string> = {
  'com.whatsapp': WHATSAPP_PROFILE,
  'com.whatsapp.w4b': WHATSAPP_PROFILE,
  'org.telegram.messenger': "The text is being dictated into Telegram. Telegram renders **bold**, __italic__, ~~strikethrough~~, `monospace` and ||spoiler|| typed inline. Prefer plain standard text; you may use **bold** or __italic__ sparingly for a word or short phrase the speaker clearly stressed, and ~~strikethrough~~ only if the speaker clearly means a correction. Never use markup Telegram does not render (no single-asterisk or single-tilde emphasis, no square brackets). No bullet lists unless the speaker explicitly asked for one. Separate paragraphs with a blank line.",
  'org.telegram.messenger.web': "The text is being dictated into Telegram. Telegram renders **bold**, __italic__, ~~strikethrough~~, `monospace` and ||spoiler|| typed inline. Prefer plain standard text; you may use **bold** or __italic__ sparingly for a word or short phrase the speaker clearly stressed, and ~~strikethrough~~ only if the speaker clearly means a correction. Never use markup Telegram does not render (no single-asterisk or single-tilde emphasis, no square brackets). No bullet lists unless the speaker explicitly asked for one. Separate paragraphs with a blank line.",
  'org.thoughtcrime.securesms': "The text is being dictated into Signal. Signal renders *bold*, _italic_, ~strikethrough~, `monospace` and ||spoiler|| typed inline. Prefer plain standard text; you may use *bold* or _italic_ sparingly for a word the speaker clearly stressed, and ~strikethrough~ only if the speaker clearly means a correction. Never use markup Signal does not render (no double-asterisk or double-tilde emphasis, no square brackets). No bullet lists unless the speaker explicitly asked for one. Separate paragraphs with a blank line.",
  'com.Slack': "The text is being dictated into Slack. Slack renders *bold*, _italic_, ~strikethrough~ and `code` typed inline. Prefer plain standard text; you may use *bold* or _italic_ sparingly for a word the speaker clearly stressed, and ~strikethrough~ only if the speaker clearly means a correction. Never use markup Slack does not render (no double-asterisk or double-tilde emphasis, no square brackets, no spoiler markers). No bullet lists unless the speaker explicitly asked for one. Separate paragraphs with a blank line.",
  'com.google.android.apps.dynamite': "The text is being dictated into Google Chat. Google Chat renders *bold*, _italic_, ~strikethrough~ and `code` typed inline. Prefer plain standard text; you may use *bold* or _italic_ sparingly for a word the speaker clearly stressed, and ~strikethrough~ only if the speaker clearly means a correction. Never use markup Google Chat does not render (no double-asterisk or double-tilde emphasis, no square brackets, no spoiler markers). No bullet lists unless the speaker explicitly asked for one. Separate paragraphs with a blank line.",
};

export const DICTATION_DEFAULT_PROFILE = "The destination app is unknown. Use plain standard text with NO formatting symbols at all (no *, no #, no dashes as list markers, no backticks, no square brackets) because the destination may not render them. Write flowing short paragraphs separated by a blank line. No bullet lists unless the speaker explicitly asked for one.";

export interface CleanupMessage {
  role: 'system' | 'user';
  content: string;
}

/**
 * The exact chat-completion message array the live cleanup fetch sends. Kept
 * as a pure function so the prompt shape is testable without the network.
 * Order: CLEANUP_SYSTEM, then the destination profile line (which itself
 * carries the explicit-instruction precedence rule), then — only when the
 * speaker used the "Formatting: ... Content: ..." marker — the instruction
 * line, then — only when the canonical-name corpus is non-empty — the
 * canonical proper nouns paragraph (NN1 v2, 2026-11-13). Everything the
 * speaker said explicitly outranks the profile.
 */
export function buildCleanupMessages(
  input: string,
  instructionText: string | undefined,
  targetApp: string | undefined,
  canonicalNames?: string[]
): CleanupMessage[] {
  const profile = (targetApp ? DICTATION_APP_PROFILES[targetApp] : undefined) ?? DICTATION_DEFAULT_PROFILE;
  let system = `${CLEANUP_SYSTEM}\n\nFormatting rules for this destination: ${profile} If the speaker gave an explicit formatting instruction, that instruction wins.`;
  if (instructionText) {
    system += `\n\nThe speaker gave an explicit formatting instruction with this dictation. Honor it exactly unless it conflicts with the never-change-meaning rules. Instruction: "${instructionText}".`;
  }
  if (canonicalNames && canonicalNames.length > 0) {
    system += `\n\nThe speaker's world uses these canonical proper nouns and special terms: ${canonicalNames.join(', ')}. If the transcript visibly misrenders one of them (a near-match garble of pronunciation), write the canonical spelling. A misrendering can be split across words or hyphens (for example 'Z-Cloud' for 'zclaude'). Only correct clear misrenderings; never change an ordinary word that merely resembles a name.`;
  }
  return [
    { role: 'system', content: system },
    { role: 'user', content: input },
  ];
}

/**
 * The exact chat-completion message array for the NAMES-ONLY fallback pass
 * (2026-11-24): used when the TypeSafe gate is unavailable but the canonical
 * corpus is non-empty, so a misrendered name can still be fixed without the
 * full rewrite pass. Pure so the prompt shape is testable without the
 * network. Deliberately conservative: the model may ONLY repair spans that are
 * clear misrenderings of a canonical term — the rest of the transcript must
 * come back byte-for-byte.
 */
export function buildNamesOnlyMessages(input: string, canonicalNames: string[]): CleanupMessage[] {
  const system =
    'You correct speech-to-text misrenderings of known names and terms. '
    + 'Return the transcript exactly as given, word for word, changing ONLY spans that are '
    + `clear misrenderings of one of these canonical terms: ${canonicalNames.join(', ')}. `
    + "A misrendering can be split across words or hyphens or sound-alike spellings "
    + "(for example 'Z-Cloud' or 'zee claude' for 'zclaude'). "
    + 'Do not rephrase, reorder, re-punctuate, fix grammar, or change any ordinary word that '
    + 'merely resembles a name. Output only the transcript.';
  return [
    { role: 'system', content: system },
    { role: 'user', content: input },
  ];
}

/**
 * The ONE Groq chat-completion fetch both passes share (the full cleanup pass
 * and the names-only fallback): same endpoint, model, temperature/reasoning
 * budget and max_tokens, caller-supplied key + timeout, abort-timer cleared on
 * every path. Resolves to the assistant content ('' when the shape is off);
 * throws on HTTP errors, aborts and JSON failures.
 */
async function groqChatCompletion(
  groqKey: string,
  timeoutMs: number,
  messages: CleanupMessage[]
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.2,
        reasoning_effort: 'low',
        max_tokens: 2048,
        messages,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    return data.choices?.[0]?.message?.content ?? '';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The exact System One request the gate call sends (NN1 v2, 2026-11-13). Pure
 * so the request shape is testable without the network. With an empty corpus:
 * state is exactly `{ transcript }` and the questions carry ONLY the untouched
 * `gate` noul question — byte-identical to the pre-namefit module. With a
 * non-empty corpus: state gains `canonical_names` and a second `namefit`
 * CHOICE question rides the SAME call, its options being the plausible
 * (token -> canonical) pairing keys for the transcript's shortlist tokens
 * (alphabetic, >=4 chars, not common English words, cap 8) plus the reserved
 * `none` abstain option. The gate question's shape and key stay untouched.
 */
export function buildGateRequest(
  input: string,
  canonicalNames: string[]
): {
  state: { transcript: string; canonical_names?: string[] };
  questions: Record<string, TypeSafeQuestion>;
} {
  const state: { transcript: string; canonical_names?: string[] } = { transcript: input };
  const questions: Record<string, TypeSafeQuestion> = {
    gate: {
      type: 'noul',
      instructions: GATE_INSTRUCTIONS,
      criteria: {
        true: 'needs a cleanup pass',
        false: 'already reads cleanly; cleanup would change nothing',
      },
    },
  };
  if (canonicalNames.length > 0) {
    state.canonical_names = canonicalNames;
    const shortlist = nameFitShortlist(input);
    const pairings = shortlist.length > 0 ? nameFitPairOptions(shortlist, canonicalNames) : null;
    if (pairings) {
      const criteria: Record<string, string | null | TypeSafeCriterionDetail> = {};
      for (const pairing of pairings) {
        const arrowIdx = pairing.indexOf(NAMEFIT_PAIR_SEPARATOR);
        const token = pairing.slice(0, arrowIdx);
        const canonical = pairing.slice(arrowIdx + NAMEFIT_PAIR_SEPARATOR.length);
        criteria[pairing] = {
          what: `the transcript token "${token}" being a garbled misrendering of the canonical term "${canonical}"`,
        };
      }
      criteria[NAMEFIT_NONE_OPTION] =
        'no pairing below is a real misrendering (or you are unsure)';
      questions['namefit'] = {
        type: 'choice',
        instructions:
          'The transcript may contain a visible misrendering (a near-match garble of pronunciation) of one of the speaker\'s canonical proper nouns or special terms, listed in canonical_names. Each option below pairs a transcript token with the canonical term it might garble. If exactly one pairing is a clear misrendering, choose it. If none is, or you are unsure, choose "none". Never choose a pairing for an ordinary word that merely resembles a canonical term.',
        criteria,
      };
    }
  }
  return { state, questions };
}

export async function cleanupDictationText(
  raw: string,
  opts?: {
    env?: Record<string, string | undefined>;
    targetApp?: string;
    gateFn?: (
      text: string
    ) => Promise<
      | { ok: true; noul: number; namefit?: { choice: string; confidence: number } | null }
      | { ok: false; reason: string }
    >;
    cleanupFn?: (text: string) => Promise<string>;
    /** Canonical-name corpus seam (tests). Default loadDictationNameCorpus(). */
    corpusFn?: () => Promise<string[]>;
    now?: () => number;
  }
): Promise<DictationCleanupOutcome> {
  const now = opts?.now ?? Date.now;
  const env = opts?.env ?? process.env;
  const started = now();

  // Entry strip: remove the "message" delivery prefix (composer path has no drain strip).
  // Idempotent with the drain's own strip. The empty-guard below covers a transcript that
  // was ONLY the prefix.
  let input = stripDictationDeliveryPrefix(raw);
  // If stripping left only the prefix itself (e.g. "message" alone), treat as empty.
  // The strip function returns the original when stripping would leave nothing.
  if (input.trim().toLowerCase() === 'message') {
    input = '';
  }

  // Marker split: mechanical "Formatting: ... Content: ..." split AFTER entry strip,
  // BEFORE any other decisioning.
  const meta = splitMetaInstruction(input);
  let instructionText: string | undefined;
  let contentText: string | undefined;
  let markerPresent = false;
  // raw_chars reports the stripped input length (unchanged convention)
  const strippedInputLength = input.length;
  if (meta) {
    instructionText = meta.instructionText;
    contentText = meta.contentText;
    markerPresent = true;
    // Use contentText for all downstream processing (length checks, cleanup, sanity guard)
    input = contentText;
  }

  try {
    // 1. Kill switch
    if (isKillSwitchOn(env)) {
      return {
        deliveredText: raw,
        note: {
          v: 1,
          decided_by: 'off',
          raw_chars: strippedInputLength,
          chars_out: raw.length,
          threshold: parseEnvThreshold(env, 'DICTATION_CLEANUP_JEV_THRESHOLD', 0.60),
          reason: 'empty',
        },
      };
    }

    // 2. Empty raw (after strip)
    if (input.trim().length === 0) {
      return {
        deliveredText: raw,
        note: {
          v: 1,
          decided_by: 'off',
          raw_chars: strippedInputLength,
          chars_out: raw.length,
          threshold: parseEnvThreshold(env, 'DICTATION_CLEANUP_JEV_THRESHOLD', 0.60),
          reason: 'empty',
        },
      };
    }

    // 3. No Groq key
    if (!env['GROQ_API_KEY']) {
      return {
        deliveredText: raw,
        note: {
          v: 1,
          decided_by: 'no-key',
          raw_chars: strippedInputLength,
          chars_out: raw.length,
          threshold: parseEnvThreshold(env, 'DICTATION_CLEANUP_JEV_THRESHOLD', 0.60),
        },
      };
    }

    const alwaysChars = parseEnvNumber(env, 'DICTATION_CLEANUP_ALWAYS_CHARS', 400);
    const threshold = parseEnvThreshold(env, 'DICTATION_CLEANUP_JEV_THRESHOLD', 0.60);
    const cleanupTimeoutMs = parseEnvNumber(env, 'DICTATION_CLEANUP_TIMEOUT_MS', 8000);
    const gateTimeoutMs = 4000;
    const namefitThreshold = parseEnvThreshold(env, 'DICTATION_NAMEFIT_THRESHOLD', NAMEFIT_DEFAULT_THRESHOLD);
    // NN1 v2: canonical names from the corpus (lazy, module-level cache).
    // Empty list -> every namefit behavior below is skipped, byte-identical
    // to the pre-namefit module. corpusFn is a test seam.
    const canonicalNames = await (opts?.corpusFn ?? loadDictationNameCorpus)();

    let decidedBy: DictationCleanupNote['decided_by'] = 'cleaned';
    let jevNoul: number | undefined;
    let msGate: number | undefined;
    let msCleanup: number | undefined;
    let delivered = raw;
    let reason: string | undefined;

    // Gate-unavailable fallback (2026-11-24): when the TypeSafe gate fails but
    // the canonical-name corpus is non-empty, ONE names-only Groq call (same
    // endpoint/model/timeout/key as the cleanup pass, via the shared helper)
    // still gets a chance to repair misrendered names, under a stricter
    // sanity band than the full rewrite: the result must be non-empty and
    // within ±30% of the input length, or raw is delivered. Any failure lands
    // on today's gate-failed note unchanged. Empty corpus -> exactly today's
    // behavior.
    const gateUnavailableOutcome = async (gateReason: string): Promise<DictationCleanupOutcome> => {
      if (canonicalNames.length > 0) {
        const namesStart = now();
        try {
          const text = await groqChatCompletion(
            env['GROQ_API_KEY']!,
            cleanupTimeoutMs,
            buildNamesOnlyMessages(input, canonicalNames)
          );
          const msNames = now() - namesStart;
          const c = text.trim();
          if (c && c.length >= input.length * 0.7 && c.length <= input.length * 1.3) {
            return {
              deliveredText: c,
              note: {
                v: 1,
                decided_by: 'names-only',
                raw_chars: strippedInputLength,
                chars_out: c.length,
                threshold,
                ms_gate: msGate,
                ms_cleanup: msNames,
                model: 'openai/gpt-oss-20b',
                reason: gateReason,
              },
            };
          }
        } catch {
          // Names-only pass failed — deliver raw via the gate-failed note below.
        }
      }
      return {
        deliveredText: raw,
        note: {
          v: 1,
          decided_by: 'gate-failed',
          raw_chars: strippedInputLength,
          chars_out: raw.length,
          threshold,
          ms_gate: msGate,
          reason: gateReason,
        },
      };
    };

    // Marker path: explicit cleanup intent -> skip Jev gate, decided_by = 'marker'
    if (markerPresent) {
      decidedBy = 'marker';
    } else {
      // 4. Always-clean path (skip gate)
      if (input.length >= alwaysChars) {
        decidedBy = 'always';
      } else {
        // 5. Gate via TypeSafe (Jev) — with the NN1 v2 `namefit` question riding
        // the SAME call when the corpus is non-empty (state gains
        // canonical_names; the gate question's shape and key stay untouched;
        // the call keeps its existing gateTimeoutMs budget and lenient parse).
        const gateStart = now();
        try {
          let gateResult: {
            ok: true;
            noul: number;
            namefit?: { choice: string; confidence: number } | null;
          } | { ok: false; reason: string };
          if (opts?.gateFn) {
            gateResult = await opts.gateFn(input);
          } else {
            const { askSystemOne } = await import('./typesafe-client.js');
            const { state, questions } = buildGateRequest(input, canonicalNames);
            const result = await askSystemOne(
              { state, questions },
              { purpose: 'dictation-cleanup-gate', timeoutMs: gateTimeoutMs, lenient: true }
            );
            if (!result.ok) {
              gateResult = { ok: false, reason: result.error };
            } else {
              const ans = result.answers.gate;
              if (!ans || ans.type !== 'noul') {
                gateResult = { ok: false, reason: 'invalid-gate-response' };
              } else {
                const fitAns = result.answers['namefit'];
                gateResult = {
                  ok: true,
                  noul: ans.noul,
                  ...(fitAns && fitAns.type === 'choice'
                    ? { namefit: { choice: fitAns.choice, confidence: fitAns.confidence } }
                    : {}),
                };
              }
            }
          }
          msGate = now() - gateStart;

          if (!gateResult.ok) {
            return await gateUnavailableOutcome(gateResult.reason);
          }

          jevNoul = gateResult.noul;
          if (gateResult.noul < threshold) {
            // NN1 v2 gate-no + namefit: one mechanical replacement, no rewrite
            // pass. Only when the corpus is non-empty and the gate call
            // returned a namefit answer pairing a shortlist token with a
            // canonical term at confidence >= DICTATION_NAMEFIT_THRESHOLD.
            let deliveredNo = input;
            let namefit: DictationCleanupNote['namefit'] | undefined;
            const rawFit = gateResult.namefit;
            if (canonicalNames.length > 0 && rawFit) {
              const fit = resolveNameFit(rawFit.choice, rawFit.confidence);
              if (fit && fit.confidence >= namefitThreshold) {
                deliveredNo = applyNameFit(input, fit.token, fit.canonical);
                namefit = fit;
              }
            }
            return {
              deliveredText: deliveredNo,
              note: {
                v: 1,
                decided_by: 'gate-no',
                raw_chars: strippedInputLength,
                chars_out: deliveredNo.length,
                jev_noul: gateResult.noul,
                threshold,
                ms_gate: msGate,
                ...(namefit ? { namefit } : {}),
              },
            };
          }
          decidedBy = 'jev';
        } catch (err) {
          msGate = now() - gateStart;
          return await gateUnavailableOutcome(errText(err));
        }
      }
    }

    // 6. Cleanup via Groq
    const cleanupStart = now();
    try {
      let cleaned: string;
      if (opts?.cleanupFn) {
        cleaned = await opts.cleanupFn(input);
      } else {
        const groqKey = env['GROQ_API_KEY']!;
        cleaned = await groqChatCompletion(
          groqKey,
          cleanupTimeoutMs,
          buildCleanupMessages(input, markerPresent ? instructionText : undefined, opts?.targetApp, canonicalNames)
        );
      }
      msCleanup = now() - cleanupStart;

      // 2026-11-06: flow point-wise lines into prose paragraphs
      cleaned = flowDictationLines(cleaned);

      // 7. Sanity guard — floor is 25% of input: dedup/restructure may legitimately
      // shorten a repetitive dictation by much more than half (live probe 2026-11-05 measured a
      // FAITHFUL rewrite at ratio 0.32, so 0.4 was too tight); below 25% is still broken output.
      const c = cleaned.trim();
      if (!c || c.length < input.length * 0.25 || c.length > input.length * 2) {
        return {
          deliveredText: raw,
          note: {
            v: 1,
            decided_by: 'sanity',
            raw_chars: strippedInputLength,
            chars_out: raw.length,
            jev_noul: jevNoul,
            threshold,
            ms_gate: msGate,
            ms_cleanup: msCleanup,
            model: 'openai/gpt-oss-20b',
            ...(markerPresent ? { marker: true } : {}),
            reason: !c ? 'empty' : c.length < input.length * 0.25 ? 'too-short' : 'too-long',
          },
        };
      }

      delivered = c;
    } catch (err) {
      msCleanup = now() - cleanupStart;
      return {
        deliveredText: raw,
        note: {
          v: 1,
          decided_by: 'cleanup-failed',
          raw_chars: strippedInputLength,
          chars_out: raw.length,
          jev_noul: jevNoul,
          threshold,
          ms_gate: msGate,
          ms_cleanup: msCleanup,
          model: 'openai/gpt-oss-20b',
          ...(markerPresent ? { marker: true } : {}),
          reason: errText(err),
        },
      };
    }

    // 8. Survivor
    return {
      deliveredText: delivered,
      note: {
        v: 1,
        decided_by: decidedBy,
        raw_chars: strippedInputLength,
        chars_out: delivered.length,
        jev_noul: jevNoul,
        threshold,
        ms_gate: msGate,
        ms_cleanup: msCleanup,
        model: 'openai/gpt-oss-20b',
        ...(markerPresent ? { marker: true } : {}),
      },
    };
  } catch (err) {
    // Unexpected throw — caught and returned as cleanup-failed with raw
    return {
      deliveredText: raw,
      note: {
        v: 1,
        decided_by: 'cleanup-failed',
        raw_chars: strippedInputLength,
        chars_out: raw.length,
        threshold: parseEnvThreshold(env, 'DICTATION_CLEANUP_JEV_THRESHOLD', 0.60),
        ...(markerPresent ? { marker: true } : {}),
        reason: errText(err),
      },
    };
  }
}

export function writeDictationCleanupNote(
  dictationRootDir: string,
  id: string,
  raw: string,
  note: DictationCleanupNote
): void {
  const { mkdirSync, writeFileSync, renameSync, unlinkSync } = require('node:fs');
  const { join } = require('node:path');
  const { randomBytes } = require('node:crypto');

  const dir = join(dictationRootDir, id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'cleanup.json');
  const tmp = `${path}.${process.pid.toString(36)}-${randomBytes(3).toString('hex')}.tmp`;

  try {
    const body = JSON.stringify({ ...note, raw_text: raw }) + '\n';
    writeFileSync(tmp, body, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean up */
    }
    log('warn', MODULE, 'cleanup-sidecar-write-failed', {
      dictationId: id,
      error: errText(err),
    });
  }
}