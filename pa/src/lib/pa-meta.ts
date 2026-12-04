/**
 * pa-meta (channel wave W2, 2026-09-26) — the pa-side home of the [PA_META]
 * envelope parser, extracted verbatim from the telegram bot's
 * `worker-reply.ts` (`parseMetadata` + its repair ladder) so ANY dispatcher
 * of pa workers (the bot's reply path, the voice-inbox channel engine's pwa
 * lanes) parses envelopes against one implementation. `parsePaMeta` is
 * `parseMetadata` byte-for-byte (renamed; return shape unchanged — the bot
 * adapter delegates and keeps its `PAMeta` cast, which is structural and
 * compile-checked against the `PaMeta` mirror below).
 *
 * Also the single source for `PA_META_PROTECTED_SKILLS` (copied from
 * `worker-reply.ts:35` — the CONFIRMED def site, not logic.ts as an earlier
 * spec line assumed; the bot re-exports it) and the `PaMeta`/`PaMetaAction`
 * interfaces (structural mirror of bot `types.ts` — field-for-field copy).
 */
import { logger } from './log.js';

// PA_META run_skill authorization (2026-08-17 audit P1-2). These skills may only be
// invoked by explicit human commands (/commit, /push, etc.) — never via PA_META
// run_skill, because LLM inference about when to git-commit/push is too unreliable for
// an operation that mutates the live tree.
export const PA_META_PROTECTED_SKILLS = new Set([
  'self-improver',
  'commit',
  'push',
  'push-public',
  'investigate-flagged',
  'update-brain',
]);

export interface PaMetaAction {
  type: 'retry_with_worker' | 'run_skill' | 'confirm_required' | 'restart_bot' | 'kb_note' | 'watch_job' | string;
  worker?: string;   // retry_with_worker: ignored by dispatch — system picks next worker by config priority.
                     // spawn_thread (AI-203 WP-1): optional per-thread worker pin (claude/zclaude/agy/codex);
                     // validated in orchestrator.ts's validateSpawnThreadAction, carried on the route, and
                     // passed to createThread's init.worker (WP-2 wires it into dispatchOpts.preferredWorker).
  skill?: string;    // for run_skill: skill name to trigger
  reason?: string;   // human-readable explanation (optional)
  domain?: string;   // for kb_note: Sources.md domain section to update (e.g. "Meetups / events calendar")
  note?: string;     // for kb_note: the dated one-line "Recent" note to record (AI-101 Layer 2 — same-turn write path)
  // AI-170 watch_job (SPEC §2.8). snake_case on the wire; logic.ts maps since_iso -> sinceIso.
  description?: string;
  check?: { type?: string; path?: string; pattern?: string; since_iso?: string; pid?: number };
  deadline_minutes?: number;
  interval_seconds?: number;
  // PA_META `question` (2026-09-02, handover Wave 1 SPEC §3.3) — closed shape validated
  // at arm time in logic.ts's applyMetaActions; the reply renders option buttons.
  text?: string;      // the question, <=500 chars
  options?: string[]; // 1..4 strings, <=40 chars each
  task_id?: string;   // optional, <=64 chars [A-Za-z0-9_-]* — links the answer to a queued task
  // AI-203 orchestrator actions (first increment): spawn_thread{title,prompt} and
  // steer_thread{thread_id,message} — same optional-field pattern as above;
  // validated in orchestrator.ts before any store write.
  title?: string;     // for spawn_thread: thread title, 1..80 chars
  prompt?: string;    // for spawn_thread: self-contained thread goal, 1..4000 chars
  thread_id?: string; // for steer_thread: `t-<n>` matching a store record
  message?: string;   // for steer_thread: the steer text, 1..4000 chars
  mode?: string;      // for steer_thread: "queue" | "interrupt" (optional — the orchestrator classifies per message)
  depends_on?: string[]; // for spawn_thread: up to 3 ids like "t-3" (from Execution threads) the new thread waits on; fail-open sanitized
  model?: string;   // for spawn_thread (WP-7/OD-4): optional per-thread model pin — /^[a-zA-Z0-9._-]{1,64}$/, validated in orchestrator.ts's validateSpawnThreadAction, stored on the record, folded into the executor's buildTopicTierExtraArgs overrides slot (last-wins over topic tunable_defaults)
}

export interface PaMeta {
  actions: PaMetaAction[];
  /** AI-234: candidate quick-reply chips the worker emits in THIS same turn,
   *  alongside its answer text. NOT an action — it has no server side effect;
   *  it is a rendering hint the surface turns into tappable chips. Plain
   *  product language only (sanitizeSuggestedItems drops non-plain entries). */
  suggested_items?: string[];
}

/** First 120 chars of a raw candidate JSON string, for warn-log excerpts
 *  (2026-09-09 incident: callers need SOMETHING to log/report besides
 *  "actions dropped" — the incident's own app.log had zero trace of it). */
const PA_META_RAW_EXCERPT_CHARS = 120;

/**
 * Conservative JSON repair for a PA_META envelope candidate (2026-09-09
 * incident, topic 13052): a worker that echoes a Windows absolute path
 * verbatim into a JSON string literal (`"C:\example repo\..."`)
 * produces lone backslashes — `\P`, `\p` — that JSON.parse rejects with
 * "Invalid \escape" even though the envelope is otherwise well-formed.
 * Escapes exactly those: a `\` NOT introducing a valid JSON escape becomes
 * `\\`. Valid escapes (`\"`, `\\`, `\n`, ...) are left untouched, and this
 * never touches anything about the parsed CONTENT — a candidate malformed
 * for any other reason still fails to parse afterward, same as before the
 * repair.
 *
 * `\u` is valid ONLY as a 4-hex-digit Unicode escape (2026-09-21 fix):
 * `\u0041` is preserved and decodes to `A`, but `\u` followed by fewer than
 * 4 hex digits (verbatim `D:\users\user`) is still a lone backslash — the
 * earlier regex preserved `\u` unconditionally, so that class kept dying
 * with "Bad Unicode escape". The scan consumes each valid escape as a pair,
 * which also keeps an odd trailing `\` in a run of 3+ backslashes a lone one.
 */
export function repairLoneBackslashes(candidate: string): string {
  const VALID_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
  const isHex = (ch: string) => /[0-9a-fA-F]/.test(ch);
  let out = '';
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = candidate[i + 1];
    if (next !== undefined && VALID_ESCAPES.has(next)) {
      out += ch + next;
      i++;
    } else if (next === 'u' && i + 5 < candidate.length &&
               isHex(candidate[i + 2]) && isHex(candidate[i + 3]) &&
               isHex(candidate[i + 4]) && isHex(candidate[i + 5])) {
      out += candidate.slice(i, i + 6);
      i += 5;
    } else {
      out += '\\\\';
    }
  }
  return out;
}

/** Backward-scan bound for the interior-quote repair: the stray quote that
 *  ends a string early always sits immediately before the reported error
 *  position (modulo whitespace) — 32 chars covers the observed cases without
 *  letting a distant unrelated quote get rewritten. */
const PA_META_QUOTE_SCAN_BACK = 32;

/** At most this many interior quotes get escaped per candidate (2026-09-21):
 *  enough for a multi-field verbatim echo, small enough that a pathological
 *  envelope falls through to the loud give-up instead of looping forever. */
const PA_META_QUOTE_REPAIR_MAX = 4;

/**
 * Backward scan for the stray interior quote a `Expected ',' or '}' after
 * property value ... position N` error points just past. Returns the index
 * of the nearest `"` at or before `pos` whose next non-whitespace char is
 * NOT a JSON delimiter (`:`, `,`, `}`, `]`) — i.e. a quote sitting inside a
 * string value rather than one ending it. An already-escaped `\"` is never
 * returned (escaping it again would turn `\` into a literal + terminator);
 * a quote at end-of-input is a boundary, not interior.
 */
function findInteriorQuote(candidate: string, pos: number): number {
  for (let i = Math.min(pos, candidate.length - 1); i >= 0 && pos - i <= PA_META_QUOTE_SCAN_BACK; i--) {
    if (candidate[i] !== '"') continue;
    if (i > 0 && candidate[i - 1] === '\\') continue;
    let j = i + 1;
    while (j < candidate.length && /\s/.test(candidate[j])) j++;
    if (j >= candidate.length) continue;
    if (!',:}]'.includes(candidate[j])) return i;
  }
  return -1;
}

/**
 * Bounded last-resort repair for the DOMINANT envelope defect (2026-09-21
 * log histogram): workers echo quoted text verbatim into JSON string values
 * (`"title":"Say "hi" back"`), and JSON.parse rejects with `Expected ',' or
 * '}' after property value ... position N`. Runs ONLY on candidates that
 * already failed plain parse and the lone-backslash pass — it can never
 * alter content that would have parsed anyway. Each iteration escapes the
 * interior quote found by findInteriorQuote and retries; any other error
 * shape or exhausted attempts returns undefined and the caller falls
 * through to the existing artifact-trim/salvage/give-up paths.
 *
 * Deliberately narrow on purpose (same rationale as the 2026-09-11/13
 * salvage): 'Unterminated string' — an envelope truncated by the output cap
 * — is a different class and is NEVER auto-closed here. Fabricating a
 * closing quote+brace would mint a structurally-valid action whose prompt
 * is silently truncated mid-thought; a loud give-up (footer + warn log +
 * thread_failed event) beats a half-instruction spawn. Structural defects
 * beyond stray quotes fail identically to before this pass existed.
 */
export function repairInteriorQuotes(candidate: string): string | undefined {
  let current = candidate;
  for (let attempt = 0; attempt <= PA_META_QUOTE_REPAIR_MAX; attempt++) {
    try {
      JSON.parse(current);
      return current;
    } catch (err) {
      const msg = (err as Error).message ?? '';
      const m = /^Expected ',' or '[}\]]' after (?:property value|array element) in JSON at position (\d+)/.exec(msg);
      if (!m) return undefined;
      const idx = findInteriorQuote(current, Number(m[1]));
      if (idx < 0 || attempt === PA_META_QUOTE_REPAIR_MAX) return undefined;
      current = current.slice(0, idx) + '\\"' + current.slice(idx + 1);
    }
  }
  return undefined;
}

/**
 * Lenient salvage normalize for a PA_META envelope candidate (2026-09-11/13
 * orchestrator-turn deaths, "Bad escaped character" poison class: a retry
 * cannot fix a deterministic parse failure, so the envelope needs a second
 * chance at parse time). Two deterministic passes, run only AFTER the plain
 * and lone-backslash repair attempts have both failed:
 *   1. Strip raw C0 control characters except the structural newline (\n).
 *      A raw control char inside a string literal is unparseable JSON,
 *      while between tokens it is transport noise whose removal is
 *      parse-neutral (inter-token tab/CR whitespace is optional in JSON).
 *      In-string removal munges that string's content — the accepted
 *      salvage contract: a delivered action beats a dead turn.
 *   2. The lone-backslash escape repair, catching poison the control-strip
 *      exposes (e.g. `\` separated from its escape char by transport noise)
 *      or that coexists with the control-char defect.
 * This is a normalize-and-retry second chance, NOT a general JSON repair
 * library: an envelope malformed for any structural reason still fails
 * afterward, exactly as it would without the salvage.
 */
function sanitizeMetaEnvelope(candidate: string): string {
  // Code-point filter ON PURPOSE: no char-class regex, so this source file
  // carries no raw control bytes and no escape-sequence lookalikes (a
  // raw-byte regex here poisoned the file once, 2026-09-13).
  const stripped = Array.from(candidate)
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c > 0x1f || c === 0x0a;
    })
    .join('');
  return repairLoneBackslashes(stripped);
}

function jsonParseErrorMessage(candidate: string): string {
  try {
    JSON.parse(candidate);
    return 'unknown parse error';
  } catch (err) {
    return (err as Error).message;
  }
}

/** Which escape-repair pass rescued a PA_META envelope (2026-09-21): the
 *  orchestrator's repair footer names the kind because "escaped stray
 *  backslashes" is wrong for the dominant interior-quote class. */
export type RepairKind = 'backslash' | 'quotes';

/**
 * Parse and strip the [PA_META] envelope from worker output.
 *
 * `parseError`/`rawExcerpt` are set only when a `[PA_META]:` envelope was
 * PRESENT but never parsed into actions — including after the backslash
 * repair above AND the lenient sanitize-and-reparse salvage — so a caller
 * that posts the reply to a chat (orchestrator.ts) can fail LOUDLY (footer +
 * warn log + topic event) instead of the failure disappearing the way it did
 * in the 2026-09-09 incident (console.warn only, no footer, no topic event,
 * `meta: null` with no signal why). `repaired` is set when the envelope
 * parsed only after an escape repair — `repairedKind` says which one
 * ('backslash' | 'quotes') so the orchestrator footer names it correctly;
 * a salvage win instead logs its own info line and returns without
 * `repaired` (quieter tier).
 */

export function parsePaMeta(output: string, executionMode = false): {
  cleaned: string;
  meta: PaMeta | null;
  parseError?: string;
  rawExcerpt?: string;
  repaired?: boolean;
  repairedKind?: RepairKind;
} {
  const withMeta = (cleaned: string, meta: PaMeta | null, extra?: { repaired?: boolean; repairedKind?: RepairKind }) =>
    ({ cleaned, meta: executionMode ? null : meta, ...extra });

  const MARKER = '[PA_META]:';
  const nlMarker = '\n' + MARKER;
  const nlPos = output.lastIndexOf(nlMarker);

  let cleanedEnd: number;
  let markerLineStart: number;

  if (nlPos >= 0) {
    cleanedEnd = nlPos;
    markerLineStart = nlPos + 1;
  } else if (output.startsWith(MARKER)) {
    cleanedEnd = 0;
    markerLineStart = 0;
  } else {
    const altNlMarker = '\nPA_META:';
    const altNlPos = output.lastIndexOf(altNlMarker);
    if (altNlPos >= 0 && !output.slice(altNlPos + altNlMarker.length).includes('\n')) {
      return withMeta(output.slice(0, altNlPos).trim(), null);
    }
    return withMeta(output, null);
  }

  const afterMarkerContent = output.slice(markerLineStart + MARKER.length).trimStart();
  if (!afterMarkerContent.startsWith('{')) {
    return withMeta(output.slice(0, cleanedEnd).trim(), null);
  }

  const jsonStart = output.indexOf('{', markerLineStart + MARKER.length);
  const jsonStr = output.slice(jsonStart).trimEnd();
  const cleaned = output.slice(0, cleanedEnd).trim();

  function tryParseMeta(candidate: string): PaMeta | null | undefined {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (!parsed || !Array.isArray(parsed['actions'])) return null;
      return parsed as unknown as PaMeta;
    } catch {
      return undefined;
    }
  }

  // Lenient salvage (2026-09-11/13 "Bad escaped character" deaths): LAST
  // chance after the plain and lone-backslash attempts — sanitize
  // control-char/escape poison and re-parse once. Success logs exactly one
  // line and proceeds normally: deliberately WITHOUT the `repaired` flag,
  // which drives the orchestrator's backslash-specific footer; sanitize is
  // its own quieter tier. Failure returns undefined and falls through to the
  // existing give-up behavior below, byte-identical.
  function salvagedMeta(candidate: string): PaMeta | null | undefined {
    const sanitized = sanitizeMetaEnvelope(candidate);
    if (sanitized === candidate) return undefined; // nothing to fix — plain+repair already covered this text
    const parsed = tryParseMeta(sanitized);
    if (parsed === undefined) return undefined;
    logger.info('pa-meta', 'PA_META envelope salvaged after sanitize', {
      excerpt: candidate.slice(0, PA_META_RAW_EXCERPT_CHARS),
    });
    return parsed;
  }

  // Escape-repair ladder shared by the full-envelope and artifact-trimmed
  // paths (2026-09-21): lone-backslash repair first, then the bounded
  // interior-quote pass ON the backslash-fixed text (a verbatim-path +
  // verbatim-quotes compound defects in both classes at once). `kind` names
  // the pass that won so the orchestrator footer can say which repair ran.
  function attemptEscapeRepairs(candidate: string): { result: PaMeta | null; kind?: RepairKind } | undefined {
    const backslashFixed = repairLoneBackslashes(candidate);
    if (backslashFixed !== candidate) {
      const parsed = tryParseMeta(backslashFixed);
      if (parsed !== undefined) return { result: parsed, kind: 'backslash' };
    }
    const quoteFixedStr = repairInteriorQuotes(backslashFixed);
    if (quoteFixedStr !== undefined && quoteFixedStr !== backslashFixed) {
      const parsed = tryParseMeta(quoteFixedStr);
      if (parsed !== undefined) return { result: parsed, kind: 'quotes' };
    }
    return undefined;
  }

  const firstAttempt = tryParseMeta(jsonStr);
  if (firstAttempt !== undefined) return withMeta(cleaned, firstAttempt);

  // 2026-09-09 incident repair: try once more with lone backslashes escaped
  // (2026-09-21: then the bounded interior-quote pass) before falling
  // through to the artifact-trim / give-up paths below.
  const repairedStr = repairLoneBackslashes(jsonStr);
  const repairAttempted = repairedStr !== jsonStr;
  {
    const r = attemptEscapeRepairs(jsonStr);
    if (r !== undefined) {
      return withMeta(cleaned, r.result, r.kind ? { repaired: true, repairedKind: r.kind } : undefined);
    }
  }

  const lastBrace = jsonStr.lastIndexOf('}');
  if (lastBrace >= 0) {
    const trailing = jsonStr.slice(lastBrace + 1).trim();
    const isArtifactOnly = trailing === '' || /^<\/?\w[\w-]*>$/.test(trailing);
    if (isArtifactOnly) {
      const candidate = jsonStr.slice(0, lastBrace + 1);
      const secondAttempt = tryParseMeta(candidate);
      if (secondAttempt !== undefined) return withMeta(cleaned, secondAttempt);
      {
        const r = attemptEscapeRepairs(candidate);
        if (r !== undefined) {
          return withMeta(cleaned, r.result, r.kind ? { repaired: true, repairedKind: r.kind } : undefined);
        }
      }
      const salvageAttempt = salvagedMeta(candidate);
      if (salvageAttempt !== undefined) return withMeta(cleaned, salvageAttempt);
      // Distinguish empty artifact (preserves envelope) from real artifact (strips marker)
      if (trailing === '') {
        // Empty trailing artifact: malformed JSON only, preserve envelope with warning
        console.warn('[pa-meta] failed to parse envelope, actions dropped', { tail: output.slice(-80) });
        return {
          ...withMeta(output, null),
          parseError: jsonParseErrorMessage(repairAttempted ? repairedStr : jsonStr),
          rawExcerpt: jsonStr.slice(0, PA_META_RAW_EXCERPT_CHARS),
        };
      }
      // Real trailing artifact (e.g. </invoke>): strip marker silently
      return withMeta(cleaned, null);
    }
  }

  // Lenient salvage (2026-09-11/13): last chance on the extracted envelope
  // before the give-up below; failure keeps every existing give-up byte.
  const salvageAttempt = salvagedMeta(jsonStr);
  if (salvageAttempt !== undefined) return withMeta(cleaned, salvageAttempt);

  // Without trailing artifact: full envelope + warn
  console.warn('[pa-meta] failed to parse envelope, actions dropped', { tail: output.slice(-80) });
  return {
    ...withMeta(output, null),
    parseError: jsonParseErrorMessage(repairAttempted ? repairedStr : jsonStr),
    rawExcerpt: jsonStr.slice(0, PA_META_RAW_EXCERPT_CHARS),
  };
}
