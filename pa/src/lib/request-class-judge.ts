/**
 * Request-class judge (regex signals 2026-09-11; TypeSafe judge 2026-09-17;
 * moved here in unified routing brain phase E, 2026-09-29) — the code/general
 * classifier as an EVAL FIXTURE. No routing path calls it: the per-turn judge
 * ladder it served (routing_policy) is retired. `pa typesafe eval --judge`
 * scores it — its Claude labeler also produces the labelled turns `pa
 * typesafe eval --tier` reads — and `pa typesafe check` sends
 * REQUEST_CLASS_QUESTION as its probe question.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { logger } from './log.js';
import { askSystemOne, type TypeSafeChoiceQuestion } from './typesafe-client.js';

export type RequestClass = 'code' | 'general';

/**
 * Built-in code/engineering signals. Conservative on purpose: a miss routes a
 * code ask to the general worker (harmless — the chain still fails over); a
 * false positive only picks a stronger worker for a chat turn. Case-
 * insensitive; tested against the whole turn text.
 */
export const DEFAULT_CODE_PATTERNS: RegExp[] = [
  // Explicit engineering verbs + artifacts
  /\b(refactor|debug|repro\b|stack ?trace|traceback|compile|hotfix|code ?review|unit ?tests?|integration ?tests?|test ?suite|merge conflict|pull request|\bpr\b diff)/i,
  // Languages / runtimes / tools
  /\b(typescript|javascript|node\.?js|npm|python|regex|sql\b|json schema|docker|kubernetes|css|html|react|git\b)/i,
  // Fix/build/implement … <code noun>
  /\b(fix|repair|patch|implement|write|add|build|update|create)\b[^.!?]{0,60}\b(bug|error|exception|crash|function|method|class|module|script|endpoint|\bapi\b|component|hook|command|parser|feature|test|tests|migration|query)\b/i,
  /\b(bug|error|exception|crash)\b[^.!?]{0,60}\b(fix|repair|patch)\b/i,
  // Version control shapes
  /\b(git|repo|repository|branch)\b[^.!?]{0,40}\b(commit|push|merge|rebase|checkout|stash|diff|conflict)\b/i,
  // Code file extensions mentioned anywhere in the text
  /\.(tsx?|jsx?|py|rb|go|rs|java|kt|swift|c|cpp|h|hpp|cs|php|sh|bat|ps1|sql|ya?ml|toml|mjs|cjs)\b/i,
];

function compileCustomPatterns(sources: readonly string[] | undefined): RegExp[] {
  if (!sources?.length) return [];
  const out: RegExp[] = [];
  for (const src of sources) {
    try {
      out.push(new RegExp(src, 'i'));
    } catch {
      // an invalid source is skipped (eval callers pass free config text)
    }
  }
  return out;
}

/** Deterministic code-vs-general classification of one text: the built-in
 *  signals plus any extra case-insensitive pattern sources. */
export function classifyRequestText(text: string, codePatterns?: readonly string[]): RequestClass {
  const patterns = [...DEFAULT_CODE_PATTERNS, ...compileCustomPatterns(codePatterns)];
  return patterns.some((p) => p.test(text)) ? 'code' : 'general';
}

function quoteArg(a: string): string {
  if (process.platform === 'win32') {
    const escaped = a.replace(/"/g, '\\"').split('%').join('"^%"');
    return `"${escaped}"`;
  }
  return a;
}

/**
 * The win32 default judge command. The agy shim's location is deployment-
 * specific — same policy as the pool router (pa/scripts/agy-pool-router.js):
 * AGY_SHIM_PATH names the operator-owned shim and wins ONLY when that
 * location has a file; a bare 'agy.cmd' falls through to PATH lookup.
 */
function resolveAgyShimCommand(): string {
  const configured = process.env.AGY_SHIM_PATH;
  if (configured && existsSync(configured)) return configured;
  return 'agy.cmd';
}

/** The agy argv for one judge call. No model ⇒ NO `--model` (the CLI's own
 *  default), never a name invented here. */
export function agyJudgeArgs(model: string | undefined, prompt: string): string[] {
  return model && model.trim().length > 0 ? ['--model', model, '-p', prompt] : ['-p', prompt];
}

/**
 * Classify a turn's text using the Antigravity (agy) CLI as a fast LLM judge.
 * Fail-open: returns undefined on timeout, non-zero exit, or unrecognized output,
 * letting the caller fall back to deterministic regex heuristics.
 */
export function classifyWithAgy(
  text: string,
  options: { model?: string; timeoutMs: number; command?: string },
): Promise<RequestClass | undefined> {
  return new Promise((resolve) => {
    try {
      const prompt = `You are a routing judge. Classify the user input as 'code' if it is about software engineering, programming, or coding tasks. Classify as 'general' otherwise. Reply ONLY with 'code' or 'general'.\n\nInput: ${text.slice(0, 1000)}`;
      const cmd = options.command || (process.platform === 'win32' ? resolveAgyShimCommand() : 'agy');
      const rawArgs = agyJudgeArgs(options.model, prompt);
      const args = process.platform === 'win32' ? rawArgs.map(quoteArg) : rawArgs;
      execFile(
        cmd,
        args,
        {
          timeout: options.timeoutMs,
          shell: process.platform === 'win32',
          windowsHide: true,
        },
        (err, stdout, _stderr) => {
          if (err) {
            logger.warn('request-class-judge', `agy judge failed or timed out: ${err.message}`, { error: String(err) });
            resolve(undefined);
            return;
          }
          let trimmed = (stdout || '').trim().toLowerCase();
          if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('`') && trimmed.endsWith('`'))) {
            trimmed = trimmed.slice(1, -1).trim();
          }
          if (trimmed === 'code' || trimmed === 'general') {
            resolve(trimmed);
            return;
          }
          logger.warn('request-class-judge', `agy judge returned unrecognized output: ${JSON.stringify(stdout)}`);
          resolve(undefined);
        },
      );
    } catch (err) {
      logger.warn('request-class-judge', `agy judge invocation error: ${(err as Error).message}`);
      resolve(undefined);
    }
  });
}

/** State cap for the TypeSafe judge (the agy path sends 1,000 chars). */
export const TYPESAFE_JUDGE_STATE_MAX_CHARS = 4000;

/**
 * The code/general question (V2, judge wording tuning, 2026-09-18, JE-4):
 * structured `{what, not_for, examples}` criteria, measured at 86% agreement
 * against 104 Claude-labelled operator requests (the prior plain-string
 * wording below scored 75%; `pa typesafe eval --judge`,
 * plans/2026-09-17-typesafe-judge-eval-result.md). The dominant miss
 * under the old wording was under-detecting code: bug reports and "why did
 * X happen" questions about the assistant's OWN dev framework read as
 * everyday app use. `not_for` on each option carves out the mirror
 * confusion — organizing the assistant's own task/backlog items uses
 * software vocabulary without asking for any software change.
 *
 * Criteria are no longer string-only: `TypeSafeChoiceQuestion.criteria` was
 * widened the same day (typesafe-client.ts) once this measurement showed
 * the API always accepted the structured shape and pa's own type was the
 * only thing forcing it into flattened strings.
 */
export const REQUEST_CLASS_QUESTION: TypeSafeChoiceQuestion = {
  type: 'choice',
  instructions:
    "Classify the request in `request`: does it ask for software engineering work on this assistant's own dev project or any codebase, or for anything else? A request that continues, checks on, or is a short reply about EARLIER technical or engineering work (for example \"go ahead\", \"fix it\", \"do it\") counts as code.",
  criteria: {
    code: {
      what:
        "Software engineering work: writing, changing, debugging, testing, reviewing, building or deploying code, scripts, configuration or infrastructure; reading or investigating logs, errors, stack traces, crashes, or unexpected behavior; explaining how a program, developer tool, or THIS ASSISTANT'S OWN workers, jobs, UI, or automations behave. Includes bug reports about the assistant's own app or bot not working, and any request about the assistant's own code.",
      not_for:
        'Managing work items as items only — adding, merging, resuming, or reordering tasks, backlog entries, or conversation threads — without asking anything about the software’s behavior to be checked, fixed, or explained. Also not for asking only for a different reply format, tone, or presentation.',
      examples: [
        'fix the crash in the parser',
        'why does the build fail on Windows',
        'add a retry to the sync script',
        'who is creating these extra processes',
        'is claude rate limited, can you check',
        "the mic icon isn't showing in the app",
        'why is the dashboard button erroring',
      ],
    },
    general: {
      what:
        "Anything else: questions, research, planning, reminders, personal admin, writing, shopping, health, travel, and using apps or services as intended. Includes operating or organizing the assistant's own workflow itself — adding, merging, resuming, or reordering its tasks, backlog items, or threads — as long as it does not ask for the underlying software to be changed, fixed, checked, or explained.",
      not_for:
        "Reporting that the assistant's own software, UI, or a worker is broken, or asking how or why its code behaves — that is code even when it reads like an everyday complaint.",
      examples: [
        'remind me to call the bank at 4pm',
        'what did the doctor say about fasting',
        'compare these two cars',
        'resume all stuck threads',
        'add this to the backlog',
        'merge this task with that one',
      ],
    },
  },
};

/** One TypeSafe code/general answer with the confidence the eval bands on. */
export interface TypeSafeJudgment {
  requestClass: RequestClass;
  confidence: number;
}

/**
 * Ask the code/general Choice once and keep its confidence. Fail-open:
 * undefined on any client failure (no key, breaker open, timeout, HTTP error,
 * bad response). `purpose` labels the client log line; the default purpose is
 * 'routing-judge', `pa typesafe eval --judge` its own.
 */
export async function judgeWithTypeSafe(
  text: string,
  options: { ask?: typeof askSystemOne; purpose?: string } = {}
): Promise<TypeSafeJudgment | undefined> {
  const ask = options.ask ?? askSystemOne;
  const result = await ask(
    {
      state: { request: text.slice(0, TYPESAFE_JUDGE_STATE_MAX_CHARS) },
      questions: { request_class: REQUEST_CLASS_QUESTION },
    },
    { purpose: options.purpose ?? 'routing-judge' }
  );
  if (!result.ok) return undefined;
  const answer = result.answers.request_class;
  if (!answer || answer.type !== 'choice') return undefined;
  const requestClass: RequestClass | undefined =
    answer.choice === 'code' ? 'code' : answer.choice === 'general' ? 'general' : undefined;
  if (requestClass === undefined) return undefined;
  return { requestClass, confidence: answer.confidence };
}

/** The agy judge's settings for the eval — the fields the retired
 *  routing_policy block once tuned, with their old defaults. */
export interface RequestClassJudgePolicy {
  judge_model?: string;
  judge_timeout_ms?: number;
  judge_command?: string;
  code_patterns?: string[];
}
export const DEFAULT_AGY_JUDGE_TIMEOUT_MS = 20000;
