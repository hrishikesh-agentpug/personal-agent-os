/**
 * Unified routing brain phase C — rung 2's JUDGMENT side (PLAN §3, INTENT
 * decision 5). The classifier's question set is rendered as a JSON-contract
 * prompt; the judge's reply is shaped into a TypeSafe answer body and run
 * through the SAME lenient validator rung 1 uses (parseTypeSafeAnswersLenient),
 * then through classifyNeeds' own per-question checks — the same full surface
 * (placement, needs, chain, steer/wait) by construction. The worker side
 * (who judges, slots, the bounded dispatch) is judge-run.ts.
 */
import { parseTypeSafeAnswersLenient, renderTypeSafeCriterion } from '../typesafe-client.js';
import type { AskOptions, TypeSafeAnswer, TypeSafeRequest, TypeSafeResult } from '../typesafe-client.js';
import type { FloorPick } from './floor.js';
import { runJudgeWorker } from './judge-run.js';
import type { JudgeRunResult, RunJudgeFn } from './judge-run.js';

export const JUDGE_DEFAULT_CONFIDENCE = 0.5;

export const JUDGE_PROMPT_HEADER =
  'You are a routing judge for an assistant. Read STATE, then answer every question in QUESTIONS. ' +
  'Do not use any tools, do not run any commands, do not read or write any files, and do not do the work described in STATE. ' +
  'Reply with exactly one JSON object and nothing else.';

/** The ask shape classifyNeeds consumes (RouteTurnInput['ask']). */
export type JudgeAskFn = (req: TypeSafeRequest, opts: AskOptions) => Promise<TypeSafeResult>;

/** The TypeSafe request rendered as a JSON-contract prompt — rung 1's exact question set. */
export function renderJudgePrompt(req: TypeSafeRequest): string {
  const lines: string[] = [JUDGE_PROMPT_HEADER, '', 'STATE (JSON):', JSON.stringify(req.state ?? {}), '', 'QUESTIONS:'];
  for (const [id, q] of Object.entries(req.questions)) {
    lines.push('', `## ${id}`, q.instructions);
    if (q.type === 'choice') {
      lines.push('Options:');
      for (const [option, criterion] of Object.entries(q.criteria)) {
        const text = renderTypeSafeCriterion(criterion);
        lines.push(text ? `- ${option}: ${text}` : `- ${option}`);
      }
    } else {
      lines.push('Answer with a number from 0 to 1 in "noul" instead of "choice".');
    }
  }
  lines.push(
    '',
    'REPLY FORMAT: exactly one JSON object, no prose, no code fence:',
    '{"answers": {"<question id>": {"choice": "<one option id of that question>", "confidence": <a number from 0 to 1>}}}',
    'Answer every question listed above, using only the option ids listed under it.',
  );
  if (req.questions.chain) {
    lines.push('For the question "chain" also add "ranking": a list of every chain option id, best first.');
  }
  return lines.join('\n');
}

/** The first JSON object in a worker's output that carries an `answers`
 *  mapping: fenced blocks (last first), then the outermost `{…}` span. */
export function extractJudgeJson(output: string): { answers: Record<string, unknown> } | undefined {
  const candidates: string[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/g;
  const fenced: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fence.exec(output)) !== null) fenced.push(m[1]);
  candidates.push(...fenced.reverse());
  const first = output.indexOf('{');
  const last = output.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(output.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate.trim());
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const answers = (value as { answers?: unknown }).answers;
        if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
          return { answers: answers as Record<string, unknown> };
        }
      }
    } catch {
      /* try the next candidate */
    }
  }
  return undefined;
}

/** Shape the judge's reply into a TypeSafe answer body and validate it with
 *  rung 1's lenient parser. `chain` probabilities come from `ranking`
 *  (best first → descending); every other choice answer maps its choice to
 *  its confidence. A missing/invalid confidence reads JUDGE_DEFAULT_CONFIDENCE.
 *  undefined = no parseable JSON object at all. */
export function parseJudgeReply(req: TypeSafeRequest, output: string): Record<string, TypeSafeAnswer> | undefined {
  const body = extractJudgeJson(output);
  if (!body) return undefined;
  const shaped: Record<string, unknown> = {};
  for (const [id, q] of Object.entries(req.questions)) {
    const raw = body.answers[id];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (q.type !== 'choice') {
      shaped[id] = { noul: r.noul };
      continue;
    }
    const options = Object.keys(q.criteria);
    const ranking = Array.isArray(r.ranking)
      ? [...new Set(r.ranking.filter((o): o is string => typeof o === 'string' && options.includes(o)))]
      : [];
    let choice = typeof r.choice === 'string' && options.includes(r.choice) ? r.choice : undefined;
    if (choice === undefined && ranking.length > 0) choice = ranking[0];
    if (choice === undefined) continue;
    const confidence =
      typeof r.confidence === 'number' && Number.isFinite(r.confidence) && r.confidence >= 0 && r.confidence <= 1
        ? r.confidence
        : JUDGE_DEFAULT_CONFIDENCE;
    const probabilities: Record<string, number> = {};
    if (ranking.length > 0) {
      ranking.forEach((option, i) => {
        probabilities[option] = (ranking.length - i) / ranking.length;
      });
    } else {
      probabilities[choice] = confidence;
    }
    shaped[id] = { choice, confidence, probabilities };
  }
  return parseTypeSafeAnswersLenient(req, { answers: shaped });
}

/** Rung 2's ask: the judge replaces the TypeSafe call; everything after it
 *  (classifyNeeds' validation, routeTurn's resolve) is rung 1's code. */
export function makeJudgeAsk(
  pick: FloorPick,
  timeoutMs: number,
  slotIndex: number,
  runJudge: RunJudgeFn = (p, prompt, t, i) => runJudgeWorker(p, prompt, t, i),
  nowFn: () => number = Date.now,
): JudgeAskFn {
  return async (req: TypeSafeRequest): Promise<TypeSafeResult> => {
    const started = nowFn();
    const latency = (): number => nowFn() - started;
    let run: JudgeRunResult;
    try {
      run = await runJudge(pick, renderJudgePrompt(req), timeoutMs, slotIndex);
    } catch {
      return { ok: false, error: 'network', latencyMs: latency(), retries: 0 };
    }
    if (!run.ok) return { ok: false, error: run.timedOut ? 'timeout' : 'network', latencyMs: latency(), retries: 0 };
    const answers = parseJudgeReply(req, run.output);
    if (!answers) return { ok: false, error: 'invalid-response', latencyMs: latency(), retries: 0 };
    return { ok: true, answers, usage: { inputTokens: 0, outputTokens: 0 }, latencyMs: latency(), status: 200, retries: 0 };
  };
}
