// Needs classifier (spec 0.1.3; extended 2026-09-19 per the
// router-as-orchestrator SPEC §1.1-§1.2). ONE askSystemOne call. The original
// TWO choice questions (capability tier + effort score) are byte-stable (the
// tier eval `tier-eval.ts` measures them); the router-as-orchestrator wave
// adds placement/target/steer_wait/chain questions to the SAME request — one
// HTTP call, one latency budget (intent decision 26: NEVER sequential asks).
// Never throws - any failure fails open to undefined. Criteria ride the
// structured {what, not_for, examples} shape (TypeSafeCriterionDetail - the
// form measured at 86% agreement on the code/general judge). Egress caps are
// enforced here defensively: the turn text to state_max_chars, topic
// name+description to topic_max_chars (original default 300); the context
// digest cap (2000) is enforced upstream by router.ts/context-reader.ts.

import type { CapabilityTier, EffortScore } from '../../types.js';
import { askSystemOne } from '../typesafe-client.js';
import type { TypeSafeErrorKind, TypeSafeRequest, TypeSafeResult, AskOptions } from '../typesafe-client.js';
import type { RoutingDeclineCause } from '../routing-provenance.js';

export interface NeedsProfile {
  tier: CapabilityTier;
  score: EffortScore;
  confidence: number;
}

export const TIER_VALUES: CapabilityTier[] = ['quick_lookup', 'standard', 'deep_reasoning', 'rich_toolchain'];
export const SCORE_VALUES: EffortScore[] = [1, 2, 3, 4, 5];

const VALID_TIERS = new Set<string>(TIER_VALUES);

const DEFAULT_TOPIC_MAX_CHARS = 300;

// §1.2 prompt-assembly caps (model_router.placement.*).
/** D5 (operator, 2026-12-09): joins the steer_wait instructions ONLY when a
 *  non-empty progress log rides the ask — the C1c literal stays exact otherwise. */
export const STEER_WAIT_PROGRESS_RULE =
  'progress_log lists what the running turn has done so far, oldest first. When this turn asks for more or ' +
  'harder work than progress_log shows the running turn doing, or contradicts it, answer steer so the turn is ' +
  're-routed; otherwise answer wait.';
export const DEFAULT_GOAL_CHARS = 80;
export const DEFAULT_SECTION_CHARS = 2400;
const INFLIGHT_VIEW_MAX = 3;
const INFLIGHT_TITLE_CHARS = 60;
const STATUS_CHARS = 40;

// §1.1 placement choices, in ask order.
export const PLACEMENT_CHOICES = ['direct', 'current', 'other', 'new', 'split2', 'split3'] as const;
export type PlacementChoice = (typeof PLACEMENT_CHOICES)[number];
const VALID_PLACEMENT = new Set<string>(PLACEMENT_CHOICES);

/** One bounded candidate view passed in by the caller (built from the
 *  voice-inbox ledger reader; §3.1). ids/short goals only — no raw turn text. */
export interface PlacementCandidateView {
  id: string;            // candidate id ('vi-<12 hex>')
  goal: string;          // short goal (caller applies the ≤ goal_chars cap)
  status: string;        // newest task's state word
  inflight: boolean;
}

/** One in-flight run view (§4.1). id = 't-<n>' or 'topic'. */
export interface InflightRunView {
  id: string;            // 't-<n>' or 'topic'
  title: string;         // ≤60 chars
  status: string;        // e.g. 'running'
}

/** C2 — the mechanical facts block. Typed, bounded, NO turn text.
 *  (routing-brain-owns-dispatch SPEC §0.1, 2026-10-19.) */
export interface SessionFacts {
  capture_exists: boolean;        // captured session exists + isLaneSessionValid passed
  session_worker?: string;        // the captured session's CLI (worker name), absent when no capture
  cli_compatible?: boolean;       // RESUME_COMPATIBLE[session_worker] === chainHead; ABSENT when chainHead unknown
  in_flight: boolean | 'unknown'; // isThreadExecutionInFlight; 'unknown' when the caller cannot see the fence
  completion_mismatch: boolean;   // target task terminal in the ledger while a dispatch is composed for it
  retry_count: number;            // incumbent record attempts
}
export type OperatorSteerPick = 'interrupt' | 'queue' | 'absent';

/** The resume ask: present ⇒ the ask gains resume_mode + resume_health with
 *  `session_facts` as state. The CALLER omits it entirely when
 *  `capture_exists` is false or `cli_compatible === false` — impossibility is
 *  never asked (the eligible-window principle, PLAN §1). */
export interface ResumeAsk {
  facts: SessionFacts;
}

export interface ClassifiedTurnPlacement {
  choice: PlacementChoice;
  /** candidate ids and/or 'new' (§1.1). Empty for direct/current. */
  targets: string[];
  /** true when the prompt-assembly section cap dropped candidates tail-first */
  truncated?: boolean;
  /** true when a target answer was invalid and the placement downgraded —
   *  the router records shadow reason '<base>+invalid-target' for it
   *  (validation failure) */
  invalidTarget?: boolean;
  /** true when the placement QUESTION was asked but the CHOICE answer was
   *  absent or garbage (completeness failure — decision 17(c)
   *  measurability): the router records shadow reason
   *  '<base>+absent-placement'. Mutually exclusive with invalidTarget by
   *  construction (targets are only validated against a valid choice). */
  absentChoice?: boolean;
}

// ---------------------------------------------------------------------------
// Unified routing brain phase B — the UNION placement question: ONE option
// set over conversations AND areas (PLAN §2.2). Asked only when the caller
// passes `union`; when it does, the R1 `candidates` question is NOT asked.
// ---------------------------------------------------------------------------

export const UNION_PLACEMENT_CHOICES = ['current', 'join', 'place', 'split2', 'split3', 'new_area'] as const;
export type UnionPlacementChoice = (typeof UNION_PLACEMENT_CHOICES)[number];
export const DEFAULT_AREA_SECTION_CHARS = 3000;
const AREA_DESCRIPTION_CHARS = 120;

/** One area candidate: a registry key and its name/description. */
export interface AreaCandidateView {
  id: string;            // registry key '<chatId>_<threadId>'
  name: string;
  description?: string;
}

export interface UnionPlacementInput {
  conversations: PlacementCandidateView[];
  areas: AreaCandidateView[];
  /** true = the work item came from a conversation/topic; `current` is offered. */
  hasOrigin: boolean;
}

export interface ClassifiedUnionPlacement {
  choice: UnionPlacementChoice;
  /** conversation ids / area ids ('new_area' allowed for split parts). Empty for current/new_area. */
  targets: string[];
  /** The placement answer's confidence (0 when absent). */
  confidence: number;
  truncated?: boolean;
  invalidTarget?: boolean;
  absentChoice?: boolean;
}

export const UNION_PLACEMENT_INSTRUCTIONS =
  'Where does this work item belong? Prefer continuing an existing conversation when it clearly belongs to one; ' +
  'otherwise put it in the BROADEST existing area that fits. ' +
  'current = continue the conversation it came from, in place; ' +
  'join = continue a DIFFERENT existing conversation listed in `conversations` (put its id in `target`); ' +
  'place = start a new conversation inside an area listed in `areas` (put the area id in `target`); ' +
  'split2/split3 = the message holds 2/3 clearly separable, UNRELATED requests (fill `target`/`target2`/`target3`); ' +
  'new_area = a genuinely new standing responsibility that no listed area covers — never an incident, follow-up or errand. ' +
  'Areas are BROAD standing responsibilities whose memory compounds (like Compliance or Shopping): when torn between two, choose the broader.';

const UNION_PLACEMENT_CRITERIA: Record<UnionPlacementChoice, { what: string; not_for?: string; examples: string[] }> = {
  current: {
    what: 'a continuation of the conversation this came from',
    not_for: 'unrelated new work',
    examples: ['a follow-up to the previous turn', 'a correction to the running task'],
  },
  join: {
    what: 'a continuation of a DIFFERENT conversation listed in `conversations`',
    not_for: 'new work, or work that continues where it came from',
    examples: ['an update for another listed conversation'],
  },
  place: {
    what: 'new work that belongs inside one of the areas listed in `areas`',
    not_for: 'a continuation of an existing conversation',
    examples: ['a new question about a listed area'],
  },
  split2: {
    what: 'the message contains clearly separable, UNRELATED parts for exactly 2 targets',
    not_for: 'single-topic messages (precision bias: do not split)',
    examples: ['two unrelated requests in one message'],
  },
  split3: {
    what: 'the message contains clearly separable, UNRELATED parts for exactly 3 targets',
    not_for: 'single-topic messages (precision bias: do not split)',
    examples: ['three unrelated requests in one message'],
  },
  new_area: {
    what: 'a genuinely new standing responsibility that no listed area covers',
    not_for: 'incidents, follow-ups, errands, or anything a listed area covers',
    examples: ['a brand-new ongoing responsibility unlike every listed area'],
  },
};

export interface ClassifiedTurn extends NeedsProfile {
  placement?: ClassifiedTurnPlacement;
  /** Phase B: the union placement answer (present iff `union` was passed). */
  union?: ClassifiedUnionPlacement;
  steerWait?: 'steer' | 'wait';
  /** worker -> probability, from the chain answer's probabilities map
   *  (decision 20). Absent = today's rank-order chain. */
  chainP?: Record<string, number>;
  /** routing-brain-owns-dispatch §0.1: the resume answer (present iff
   *  `resumeAsk` was supplied AND the resume_mode answer was valid).
   *  Absent = the consumer runs today's deterministic table. */
  resume?: { choice: 'resume' | 'fresh'; health?: number };
}

function capStr(v: string | undefined, max: number): string {
  if (!v) return '';
  return v.length > max ? v.slice(0, max) : v;
}

/** The ask's failure kind → the decline cause recorded on the ledger row
 *  (router-decline logging, 2026-10-16). `invalid-response` means the answer
 *  arrived but failed the schema; the transport failures mean the brain was
 *  simply unavailable. */
function declineFromAskError(error: TypeSafeErrorKind): RoutingDeclineCause {
  if (error === 'timeout') return 'timeout';
  if (error === 'invalid-response') return 'schema-reject';
  return 'unavailable';
}

/** classifyNeeds plus WHY it failed (router-decline logging, 2026-10-16):
 *  `needs` is undefined exactly when the classifier failed open, and `decline`
 *  names the cause when it is knowable (undefined = honestly unknown). */
export async function classifyNeedsDetailed(input: {
  text: string;
  contextDigest: string;
  topic: { name?: string; description?: string };
  caps: { state_max_chars: number; topic_max_chars?: number };
  /** When present (even empty), adds the placement question (§1.1). */
  candidates?: PlacementCandidateView[];
  /** Phase B: the union placement question (wins over candidates). */
  union?: UnionPlacementInput;
  /** When non-empty, adds the steer_wait question (§1.1). */
  currentInflight?: InflightRunView[];
  /** D4 (2026-12-09): the running turn's newest work-step progress lines, oldest first. */
  progressLog?: readonly string[];
  /** Distinct table workers (config order); when present and non-empty,
   *  adds the chain question (§1.1). */
  chainWorkers?: string[];
  /** routing-brain-owns-dispatch §0.1: when present, adds the resume_mode +
   *  resume_health questions and the `session_facts` state block (the facts
   *  verbatim). Callers omit it when the capture is missing or
   *  CLI-incompatible — impossibility is never asked. */
  resumeAsk?: ResumeAsk;
  /** §0.1: when present and ≠ 'absent', adds the `operator_steer_pick` state
   *  key. This wave's ask sites always pass 'absent' (operator picks are
   *  settled without asking); the field is schema-complete per PLAN C1c. */
  operatorSteerPick?: OperatorSteerPick;
  /** Prompt-assembly caps (§1.2); defaults 80/2400. */
  placement?: { goal_chars?: number; section_chars?: number; area_section_chars?: number };
  ask?: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;
}): Promise<{ needs?: ClassifiedTurn; decline?: RoutingDeclineCause }> {
  try {
    const ask = input.ask ?? askSystemOne;
    const cappedText = input.text.length > input.caps.state_max_chars
      ? input.text.slice(0, input.caps.state_max_chars)
      : input.text;
    const topicMax =
      Number.isFinite(input.caps.topic_max_chars) && (input.caps.topic_max_chars ?? 0) > 0
        ? input.caps.topic_max_chars!
        : DEFAULT_TOPIC_MAX_CHARS;

    const goalChars =
      Number.isFinite(input.placement?.goal_chars) && (input.placement?.goal_chars ?? 0) > 0
        ? input.placement!.goal_chars!
        : DEFAULT_GOAL_CHARS;
    const sectionChars =
      Number.isFinite(input.placement?.section_chars) && (input.placement?.section_chars ?? 0) > 0
        ? input.placement!.section_chars!
        : DEFAULT_SECTION_CHARS;

    const hasUnion = input.union !== undefined;
    const hasCandidates = input.candidates !== undefined && !hasUnion;
    const allCandidates = (input.candidates ?? []).map((c) => ({
      id: String(c.id),
      goal: capStr(c.goal, goalChars),
      status: capStr(c.status, STATUS_CHARS),
      inflight: !!c.inflight,
    }));
    // §1.2: the prompt-assembly section cap drops candidates TAIL-FIRST,
    // never splitting a goal mid-line; truncation is expected at the defaults
    // (25 × ~120 chars ≈ 3000 > 2400) and recorded (truncated -> the router's
    // shadow line).
    let truncated = false;
    let section = allCandidates;
    while (JSON.stringify(section).length > sectionChars && section.length > 0) {
      section = section.slice(0, -1);
      truncated = true;
    }
    const progressLog = (input.progressLog ?? []).filter((l) => typeof l === 'string' && l.trim() !== '');
    const inflight = (input.currentInflight ?? []).slice(0, INFLIGHT_VIEW_MAX).map((r) => ({
      id: String(r.id),
      title: capStr(r.title, INFLIGHT_TITLE_CHARS),
      status: capStr(r.status, STATUS_CHARS),
    }));

    // Phase B union sections: conversations under section_chars, areas under
    // area_section_chars — each dropped TAIL-FIRST (callers order areas
    // standing-first), truncation recorded once for the shadow line.
    const areaSectionChars =
      Number.isFinite(input.placement?.area_section_chars) && (input.placement?.area_section_chars ?? 0) > 0
        ? input.placement!.area_section_chars!
        : DEFAULT_AREA_SECTION_CHARS;
    let unionTruncated = false;
    let unionConvs = (input.union?.conversations ?? []).map((c) => ({
      id: String(c.id),
      goal: capStr(c.goal, goalChars),
      status: capStr(c.status, STATUS_CHARS),
      inflight: !!c.inflight,
    }));
    while (JSON.stringify(unionConvs).length > sectionChars && unionConvs.length > 0) {
      unionConvs = unionConvs.slice(0, -1);
      unionTruncated = true;
    }
    let unionAreas: Array<{ id: string; name: string; description?: string }> = (input.union?.areas ?? []).map((a) => {
      const description = capStr(a.description, AREA_DESCRIPTION_CHARS);
      return description
        ? { id: String(a.id), name: capStr(a.name, goalChars), description }
        : { id: String(a.id), name: capStr(a.name, goalChars) };
    });
    while (JSON.stringify(unionAreas).length > areaSectionChars && unionAreas.length > 0) {
      unionAreas = unionAreas.slice(0, -1);
      unionTruncated = true;
    }
    const unionHasOrigin = input.union?.hasOrigin === true;
    const unionOffered = UNION_PLACEMENT_CHOICES.filter((c) => c !== 'current' || unionHasOrigin);

    const request: TypeSafeRequest = {
      state: {
        text: cappedText,
        context_digest: input.contextDigest,
        topic_name: capStr(input.topic.name, topicMax),
        topic_description: capStr(input.topic.description, topicMax),
        ...(hasCandidates ? { candidates: section } : {}),
        ...(inflight.length > 0 ? { current_inflight: inflight } : {}),
        ...(progressLog.length > 0 ? { progress_log: [...progressLog] } : {}),
        ...(hasUnion ? { conversations: unionConvs, areas: unionAreas } : {}),
        // §0.1: each ask block adds its questions/state ONLY when supplied
        // (the candidates/currentInflight/chainWorkers pattern).
        ...(input.resumeAsk !== undefined ? { session_facts: input.resumeAsk.facts } : {}),
        ...(input.operatorSteerPick !== undefined && input.operatorSteerPick !== 'absent'
          ? { operator_steer_pick: input.operatorSteerPick }
          : {}),
      },
      questions: {
        tier: {
          type: 'choice',
          instructions:
            'Classify what this turn needs. quick_lookup = an instant factual lookup or trivial edit; ' +
            'standard = an ordinary single-file edit or question; deep_reasoning = multi-step analysis, ' +
            'design judgment or debugging; rich_toolchain = a long agentic task needing tool execution.',
          criteria: {
            quick_lookup: {
              what: 'an instant factual lookup or trivial edit answerable from the text alone',
              not_for: 'anything needing tool use or multi-step work',
              examples: ['one factual question', 'a one-word reply'],
            },
            standard: {
              what: 'an ordinary single-file edit or one-shot question',
              not_for:
                'multi-step analysis or tool loops; implementation/build/integrate/feature ' +
                'requests (e.g. "build X", "integrate Y", "add Z to...")',
              examples: ['fix a button label', 'summarize a doc'],
            },
            deep_reasoning: {
              what: 'multi-step analysis, design judgment, or debugging across files',
              not_for: 'single-step lookups or edits',
              examples: [
                'architecture trade-off',
                'root-cause across modules',
                'build a new UI component',
                'integrate an external API',
              ],
            },
            rich_toolchain: {
              what: 'a long agentic task needing build/test/terminal loops or many tools',
              not_for: 'prose-only answers',
              examples: ['implement+test a feature', 'run a migration'],
            },
          },
        },
        score: {
          type: 'choice',
          instructions:
            'How much reasoning effort does this turn need? 1 = trivial, 2 = simple, ' +
            '3 = ordinary, 4 = hard, 5 = hardest.',
          criteria: {
            '1': {
              what: 'a trivial lookup or one-word reply',
              not_for: 'anything needing real work',
              examples: ['what time is it in London', 'ok'],
            },
            '2': {
              what: 'a simple mechanical change',
              not_for: 'analysis or design judgment',
              examples: ['rename this variable', 'fix the typo'],
            },
            '3': {
              what: 'an ordinary task',
              not_for: 'trivial replies or deep multi-file work',
              examples: ['summarize this page', 'small one-file fix'],
            },
            '4': {
              what: 'hard work that needs care',
              not_for: 'simple or mechanical turns',
              examples: ['debug a failing test', 'refactor a module'],
            },
            '5': {
              what: 'the hardest class of task',
              not_for: 'anything bounded or single-step',
              examples: ['design a new subsystem', 'root-cause a production outage'],
            },
          },
        },
        ...(hasCandidates
          ? {
              placement: {
                type: 'choice' as const,
                instructions:
                  'Where should this turn be placed? default is same-place (direct/current) unless the request ' +
                  'clearly belongs to another conversation; split only for clearly separable, unrelated parts (2–3 max). ' +
                  'direct = answer here without a conversation; current = continue this conversation in place; ' +
                  'other = continue a DIFFERENT existing conversation (pick its id in `target`); ' +
                  'new = start a new conversation; split2/split3 = split across 2/3 targets (then and only then ' +
                  'fill `target`/`target2`/`target3`). ' +
                  'Topics are BROAD standing AREAS whose memory compounds (like Compliance or Shopping), not ' +
                  'incident threads: when torn between candidates, choose the BROADER area; `new` is only for a ' +
                  'genuinely new standing area — incidents, follow-ups and errands fold into an existing area.',
                criteria: {
                  direct: {
                    what: 'a one-off question or task that belongs to no ongoing conversation',
                    not_for: 'continuing or starting tracked conversations',
                    examples: ['a quick factual question', 'a standalone command-like request'],
                  },
                  current: {
                    what: 'a continuation of the CURRENT conversation',
                    not_for: 'unrelated new work',
                    examples: ['a follow-up to the previous turn', 'a correction to the running task'],
                  },
                  other: {
                    what: 'a continuation of a DIFFERENT existing conversation listed in `candidates` — when several fit, choose the BROADEST area',
                    not_for: 'same-place work or brand-new work',
                    examples: ['an update for another listed conversation'],
                  },
                  new: {
                    what: 'clearly NEW work that fits no listed conversation AND forms a new standing area (an ongoing responsibility), not a one-off',
                    not_for: 'incidents, follow-ups, errands, or anything matching a listed candidate — those fold into the broadest fitting existing area',
                    examples: ['a brand-new ongoing area unlike every candidate'],
                  },
                  split2: {
                    what: 'the message contains clearly separable, UNRELATED parts for exactly 2 targets',
                    not_for: 'single-topic messages (precision bias: default same-place)',
                    examples: ['two unrelated requests in one message'],
                  },
                  split3: {
                    what: 'the message contains clearly separable, UNRELATED parts for exactly 3 targets',
                    not_for: 'single-topic messages (precision bias: default same-place)',
                    examples: ['three unrelated requests in one message'],
                  },
                },
              },
            }
          : {}),
        ...(hasCandidates && section.length > 0
          ? {
              target: targetQuestion(section, 'The FIRST target of the placement (candidate id, or "new" when placement is `new`).'),
              target2: targetQuestion(section, 'The SECOND target (only meaningful when splitting; ignored otherwise).'),
              target3: targetQuestion(section, 'The THIRD target (only meaningful for split3; ignored otherwise).'),
            }
          : {}),
        ...(hasUnion
          ? {
              placement: {
                type: 'choice' as const,
                instructions: UNION_PLACEMENT_INSTRUCTIONS,
                criteria: Object.fromEntries(unionOffered.map((c) => [c, UNION_PLACEMENT_CRITERIA[c]])),
              },
            }
          : {}),
        ...(hasUnion && unionConvs.length + unionAreas.length > 0
          ? {
              target: unionTargetQuestion(unionConvs, unionAreas, 'The FIRST target: a conversation id for `join`, an area id for `place`, or either for a split part ("new_area" for a split part that is a new area).'),
              target2: unionTargetQuestion(unionConvs, unionAreas, 'The SECOND target (only meaningful when splitting; ignored otherwise).'),
              target3: unionTargetQuestion(unionConvs, unionAreas, 'The THIRD target (only meaningful for split3; ignored otherwise).'),
            }
          : {}),
        ...((input.currentInflight ?? []).length > 0
          ? {
              steer_wait: {
                type: 'choice' as const,
                instructions:
                  'A run is IN FLIGHT in this conversation. steer = interrupt it and apply this turn as the ' +
                  'correction now; wait = queue this turn behind the in-flight run. Both errors are bounded.' +
                  (progressLog.length > 0 ? ` ${STEER_WAIT_PROGRESS_RULE}` : ''),
                criteria: {
                  steer: {
                    what: 'the new turn corrects or supersedes the in-flight work',
                    not_for: 'independent requests that can simply queue',
                    examples: ['a fix to the instruction just sent', 'the task changed direction'],
                  },
                  wait: {
                    what: 'the turn can wait its turn behind the running work',
                    not_for: 'corrections to what is running right now',
                    examples: ['an unrelated follow-up request'],
                  },
                },
              },
            }
          : {}),
        // §0.1 (routing-brain-owns-dispatch, 2026-10-19): the resume pair rides
        // the SAME one-ask request when resumeAsk is supplied. Copy is
        // verbatim from SPEC §0.1 — do not reword (the C1c fork guard covers
        // steer_wait; the resume copy binds the same way).
        ...(input.resumeAsk !== undefined
          ? {
              resume_mode: {
                type: 'choice' as const,
                instructions:
                  'The conversation has a captured CLI session it could continue. resume = continue that session with this turn; ' +
                  'fresh = start a new session because the captured one looks unhealthy. ' +
                  "A worker or auth failure is NOT unhealth — the failover worker's own captured thread resumes, " +
                  'and auth recovers via relogin. The one unhealthy signal is when the task already finished ' +
                  'but the session does not know it.',
                criteria: {
                  resume: {
                    what: 'the captured session is healthy enough to continue',
                    not_for: 'a captured session that no longer matches the task state',
                    examples: ['a normal follow-up to earlier work', 'a steer to running work'],
                  },
                  fresh: {
                    what: 'the captured session looks unhealthy — usually the task reached a terminal state the session never saw',
                    not_for: 'worker-run failures, auth stalls, or mere age (none of these is unhealth)',
                    examples: ['the task was already completed elsewhere', 'the session contradicts the ledger'],
                  },
                },
              },
              resume_health: {
                type: 'choice' as const,
                instructions:
                  'How healthy is the captured session for continuing? 1 = clearly unusable, 3 = ordinary, ' +
                  '5 = clearly healthy. This never escalates anything on its own — it labels the resume choice.',
                criteria: {
                  '1': {
                    what: 'clearly unhealthy — the session contradicts the ledger',
                    not_for: 'an ordinary or healthy session',
                    examples: ['the task was already completed elsewhere'],
                  },
                  '2': {
                    what: 'probably unhealthy — a real doubt about continuing',
                    not_for: 'a mere worker or auth failure',
                    examples: ['the session state disagrees with the ledger'],
                  },
                  '3': {
                    what: 'ordinary — neither a red flag nor a clean bill',
                    not_for: 'clear verdicts in either direction',
                    examples: ['a routine continuation with no anomalies'],
                  },
                  '4': {
                    what: 'probably healthy — no real doubt',
                    not_for: 'a session that contradicts the ledger',
                    examples: ['a normal follow-up on a valid session'],
                  },
                  '5': {
                    what: 'clearly healthy — a plain follow-up',
                    not_for: 'anything suggesting the session is stale',
                    examples: ['a follow-up to earlier work with the session intact'],
                  },
                },
              },
            }
          : {}),
        ...((input.chainWorkers ?? []).length > 0
          ? {
              chain: {
                type: 'choice' as const,
                instructions:
                  'Rank the dispatch-chain candidates for this turn: which worker should serve it first? ' +
                  'The answer is one worker; the per-option probabilities are the ranking payload.',
                criteria: Object.fromEntries(
                  (input.chainWorkers ?? []).map((w) => [
                    w,
                    {
                      what: `serve this turn on ${w}`,
                      not_for: undefined,
                      examples: [] as string[],
                    },
                  ])
                ),
              },
            }
          : {}),
      },
    };

    // Lenient parse (M1): a missing/out-of-options answer for ONE question is
    // marked absent instead of voiding the whole response — the fail-open
    // contract binds HERE, per question, and only tier/score failure fails
    // the classification.
    const result = await ask(request, { purpose: 'model-router', lenient: true });
    if (!result.ok) return { decline: declineFromAskError(result.error) };
    const tierAns = result.answers.tier;
    const scoreAns = result.answers.score;
    if (!tierAns || tierAns.type !== 'choice' || !VALID_TIERS.has(tierAns.choice)) return { decline: 'schema-reject' };
    if (!scoreAns || scoreAns.type !== 'choice') return { decline: 'schema-reject' };
    const score = Number(scoreAns.choice);
    if (!SCORE_VALUES.includes(score as EffortScore)) return { decline: 'schema-reject' };
    const confidence = Math.min(tierAns.confidence ?? 0, scoreAns.confidence ?? 0);

    const out: ClassifiedTurn = { tier: tierAns.choice as CapabilityTier, score: score as EffortScore, confidence };

    // Per-question fail-open validation (§1.1): a bad NEW answer never fails
    // the whole ask when tier/score succeeded — it degrades to today's
    // behavior (no placement, rank-order chain, no steer/wait).

    // placement (+ targets). Unknown placement choice -> no placement at all.
    const placeAns = result.answers.placement;
    if (hasCandidates && placeAns && placeAns.type === 'choice' && VALID_PLACEMENT.has(placeAns.choice)) {
      const choice = placeAns.choice as PlacementChoice;
      const validIds = new Set(section.map((c) => c.id));
      const targetOf = (id: string | undefined): string | undefined => {
        if (!id) return undefined;
        // 'new' is valid for every target slot; a candidate id must be listed.
        if (id === 'new') return 'new';
        return validIds.has(id) ? id : undefined;
      };
      let targets: string[] = [];
      let invalid = false;
      if (choice === 'new') {
        targets = ['new'];
      } else if (choice === 'other') {
        const t = targetOf((result.answers.target as { choice?: string } | undefined)?.choice);
        if (t === undefined) {
          invalid = true;
        } else {
          targets = [t];
        }
      } else if (choice === 'split2' || choice === 'split3') {
        const wanted = choice === 'split2' ? ['target', 'target2'] : ['target', 'target2', 'target3'];
        const seen = new Set<string>();
        for (const q of wanted) {
          const t = targetOf((result.answers[q] as { choice?: string } | undefined)?.choice);
          if (t === undefined) {
            invalid = true;
            continue;
          }
          if (!seen.has(t)) {
            seen.add(t);
            targets.push(t);
          }
        }
      }
      let finalChoice: PlacementChoice = choice;
      if (invalid) {
        // §1.1: an invalid/unknown placement target downgrades to `current`
        // with shadow reason 'invalid-target'.
        finalChoice = 'current';
        targets = [];
      }
      out.placement = {
        choice: finalChoice,
        targets,
        ...(truncated ? { truncated: true } : {}),
        ...(invalid ? { invalidTarget: true } : {}),
      };
    } else if (hasCandidates) {
      // placement asked but the CHOICE answer was absent/garbage (M1
      // fail-open contract + adjudication 2026-09-19): degrade to `current`
      // — the in-place no-op — and record the COMPLETENESS failure
      // ('+absent-placement') distinctly from a validation failure
      // ('+invalid-target'), so the flip review can count both classes.
      out.placement = {
        choice: 'current',
        targets: [],
        absentChoice: true,
        ...(truncated ? { truncated: true } : {}),
      };
    } else {
      out.placement = undefined;
    }

    // Phase B: the union placement answer. Degrade rules mirror R1 (M1): an
    // absent/garbage choice or ANY invalid target never fails the ask — it
    // degrades to `current` (the in-place no-op) and records WHY.
    if (hasUnion) {
      const convIds = new Set(unionConvs.map((c) => c.id));
      const areaIds = new Set(unionAreas.map((a) => a.id));
      const unionAns = result.answers.placement;
      const offeredSet = new Set<string>(unionOffered);
      const pick = (q: string): string | undefined => (result.answers[q] as { choice?: string } | undefined)?.choice;
      if (unionAns && unionAns.type === 'choice' && offeredSet.has(unionAns.choice)) {
        const choice = unionAns.choice as UnionPlacementChoice;
        let targets: string[] = [];
        let invalid = false;
        if (choice === 'join') {
          const t = pick('target');
          if (t !== undefined && convIds.has(t)) targets = [t];
          else invalid = true;
        } else if (choice === 'place') {
          const t = pick('target');
          if (t !== undefined && areaIds.has(t)) targets = [t];
          else invalid = true;
        } else if (choice === 'split2' || choice === 'split3') {
          const wanted = choice === 'split2' ? ['target', 'target2'] : ['target', 'target2', 'target3'];
          const seen = new Set<string>();
          for (const q of wanted) {
            const t = pick(q);
            if (t === undefined || !(convIds.has(t) || areaIds.has(t) || t === 'new_area')) {
              invalid = true;
              continue;
            }
            if (!seen.has(t)) {
              seen.add(t);
              targets.push(t);
            }
          }
        }
        const confidence = typeof unionAns.confidence === 'number' ? unionAns.confidence : 0;
        out.union = invalid
          ? { choice: 'current', targets: [], confidence, invalidTarget: true, ...(unionTruncated ? { truncated: true } : {}) }
          : { choice, targets, confidence, ...(unionTruncated ? { truncated: true } : {}) };
      } else {
        out.union = { choice: 'current', targets: [], confidence: 0, absentChoice: true, ...(unionTruncated ? { truncated: true } : {}) };
      }
    }

    // steer/wait — the answer when valid; ABSENT/INVALID degrades to 'wait'
    // (M1: wait IS the default behavior, so the parse-boundary fail-open
    // records the queue-behind decision). Consulted only for 'current'
    // placements downstream (§4.3).
    if ((input.currentInflight ?? []).length > 0) {
      const swAns = result.answers.steer_wait;
      out.steerWait =
        swAns && swAns.type === 'choice' && (swAns.choice === 'steer' || swAns.choice === 'wait')
          ? swAns.choice
          : 'wait';
    }

    // resume/fresh (§0.1) — the lenient SIBLING of the steer parse, with the
    // opposite absent-path: an ABSENT/INVALID resume_mode answer leaves
    // `needs.resume` UNDEFINED (no answer — the consumer runs today's
    // deterministic table). NOT a decline and NOT an absent-choice degrade
    // object: only tier/score failure fails the ask. resume_health
    // absent/invalid leaves `health` undefined; a valid choice still binds.
    if (input.resumeAsk !== undefined) {
      const rmAns = result.answers.resume_mode;
      if (rmAns && rmAns.type === 'choice' && (rmAns.choice === 'resume' || rmAns.choice === 'fresh')) {
        const rhAns = result.answers.resume_health;
        const health =
          rhAns && rhAns.type === 'choice' && (rhAns.choice === '1' || rhAns.choice === '2' || rhAns.choice === '3' || rhAns.choice === '4' || rhAns.choice === '5')
            ? Number(rhAns.choice)
            : undefined;
        out.resume = { choice: rmAns.choice, ...(health !== undefined ? { health } : {}) };
      }
    }

    // chain — the DECISION payload is the probabilities map (decision 20);
    // a missing/invalid answer degrades to the rank-order chain.
    const chainAns = result.answers.chain;
    if (chainAns && chainAns.type === 'choice' && chainAns.probabilities && Object.keys(chainAns.probabilities).length > 0) {
      out.chainP = { ...chainAns.probabilities };
    }

    return { needs: out };
  } catch {
    return { decline: 'unavailable' };
  }
}

/** The ONE classify ask (never throws — any failure fails open to undefined).
 *  The decline-aware variant is `classifyNeedsDetailed`. */
export async function classifyNeeds(input: {
  text: string;
  contextDigest: string;
  topic: { name?: string; description?: string };
  caps: { state_max_chars: number; topic_max_chars?: number };
  candidates?: PlacementCandidateView[];
  union?: UnionPlacementInput;
  currentInflight?: InflightRunView[];
  progressLog?: readonly string[];
  chainWorkers?: string[];
  resumeAsk?: ResumeAsk;
  operatorSteerPick?: OperatorSteerPick;
  placement?: { goal_chars?: number; section_chars?: number; area_section_chars?: number };
  ask?: (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;
}): Promise<ClassifiedTurn | undefined> {
  return (await classifyNeedsDetailed(input)).needs;
}

// The target questions share the candidate-id option set; only the
// instructions differ.
function targetQuestion(
  candidates: Array<{ id: string; goal: string; status: string; inflight: boolean }>,
  instructions: string
) {
  return {
    type: 'choice' as const,
    instructions,
    criteria: Object.fromEntries([
      ...candidates.map((c) => [
        c.id,
        {
          what: `the conversation "${c.goal}" (${c.status}${c.inflight ? ', in flight' : ''})`,
          not_for: undefined,
          examples: [] as string[],
        },
      ]),
      ['new', { what: 'a brand-new conversation', not_for: undefined, examples: [] as string[] }],
    ]),
  };
}

// Phase B: the union target questions share ONE option set — conversation ids,
// area ids, and 'new_area' (split parts only); only the instructions differ.
function unionTargetQuestion(
  conversations: Array<{ id: string; goal: string; status: string; inflight: boolean }>,
  areas: Array<{ id: string; name: string; description?: string }>,
  instructions: string,
) {
  return {
    type: 'choice' as const,
    instructions,
    criteria: Object.fromEntries([
      ...conversations.map((c) => [
        c.id,
        {
          what: `the conversation "${c.goal}" (${c.status}${c.inflight ? ', in flight' : ''})`,
          not_for: undefined,
          examples: [] as string[],
        },
      ]),
      ...areas.map((a) => [
        a.id,
        {
          what: `the area "${a.name}"${a.description ? `: ${a.description}` : ''}`,
          not_for: undefined,
          examples: [] as string[],
        },
      ]),
      ['new_area', { what: 'a genuinely new area (split parts only)', not_for: undefined, examples: [] as string[] }],
    ]),
  };
}
