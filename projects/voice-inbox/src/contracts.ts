/**
 * Voice-inbox contracts (AI-201): the typed input-request (widget) contract,
 * the telemetry event vocabulary, and the answer/API payload types.
 *
 * This file is the single TS source for three spec sections:
 *   - the seven-kind input-request table (§4): `validateInputRequest` enforces
 *     it, the worker scripts (python) mirror it, and the PWA renders only what
 *     it allows. This is the prompt-injection boundary: the model writes only
 *     `prompt` copy (and choice option labels) — every other field is fixed,
 *     unknown fields reject, and hostile input never throws.
 *   - the telemetry event vocabulary (§5): the same 11 kinds the ledger's
 *     SQL CHECK constraint pins. The python worker scripts byte-sync their
 *     copies against the SQL block + this list (the python test owns that
 *     sync); editing one side without the other fails a gate.
 *   - the per-kind answer shapes (§4 answer column) + the fixed submission ack.
 *
 * Validator style copied from pa's `validateKeyboardRequest`: a discriminated
 * result, never a throw.
 */

// ---------------------------------------------------------------------------
// Widget kinds + per-kind params (§4 table)
// ---------------------------------------------------------------------------

export const INPUT_KINDS = ['secret', 'text', 'choice', 'oauth', 'file', 'confirm', 'form'] as const;
export type InputKind = (typeof INPUT_KINDS)[number];

/** Providers the generalized `oauth` widget accepts. A model-supplied provider
 * outside this list rejects. No longer the Phase-A frozen single-provider
 * list: `codex` is a device-flow provider whose card is display-only — it
 * shows `auth_url` + `user_code` and the codex CLI owns the exchange (no
 * callback ever fires; no token file is written here). */
export const OAUTH_PROVIDERS = ['google', 'codex'] as const;
export type OauthProvider = (typeof OAUTH_PROVIDERS)[number];

/** Hard limits from the §4 table. The python `task_input.py` validator mirrors
 * these numbers — change both together. */
export const INPUT_LIMITS = {
  /** `prompt` (model-written copy) — 1..500 chars, all kinds. */
  PROMPT_MAX: 500,
  /** `placeholder` (secret/text) — 0..100 chars. */
  PLACEHOLDER_MAX: 100,
  /** secret answer value — 1..1000 chars. */
  SECRET_VALUE_MAX: 1000,
  /** text answer value — 1..10000 chars. */
  TEXT_VALUE_MAX: 10000,
  /** choice: 1..6 options, each 1..60 chars. */
  CHOICE_OPTIONS_MAX: 6,
  CHOICE_OPTION_MAX: 60,
  /** file: ≤5 dot-extension allowlist entries. */
  FILE_ACCEPT_MAX: 5,
  /** file: max_bytes cap — 25 MB. */
  FILE_MAX_BYTES_MAX: 26_214_400,
  /** form: 1..8 steps. */
  FORM_STEPS_MAX: 8,
  /** form step: title 1..60 chars (the CHOICE_OPTION_MAX family). */
  FORM_STEP_TITLE_MAX: 60,
  /** form step: the one-line "what this decides" context, 1..200 chars; a
   * locked step's recorded answer uses the same cap. */
  FORM_STEP_DECIDE_MAX: 200,
  /** form option note: 1..200 chars. */
  FORM_OPTION_NOTE_MAX: 200,
  /** form: the serialized steps array caps at this many chars. */
  FORM_STEPS_JSON_MAX: 20_000,
  /** form answer: per-step free-text/label entry, 1..10000 chars (answer side) — same cap as a text/choice typed answer, because every form step takes the operator's own typed or recorded words. */
  FORM_ANSWER_MAX: 10000,
  /** form: per-step file upload cap — 10 MB. */
  FORM_FILE_MAX_BYTES: 10_485_760,
} as const;

/** form: allowed extensions for step file uploads (images + pdf/doc/txt/csv). */
export const FORM_FILE_EXTENSIONS: readonly string[] = [
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
  '.pdf', '.doc', '.docx', '.txt', '.csv',
];

export interface SecretParams {
  placeholder?: string;
}

export interface TextParams {
  placeholder?: string;
  multiline?: boolean;
}

export interface ChoiceParams {
  options: string[];
}

/** confirm has no params — prompt copy only. */
export interface ConfirmParams {
  never?: never;
}

export interface OauthParams {
  provider: string;
  user_code?: string;
  confirmable?: boolean;
}

export interface FileParams {
  /** Dot-extensions, e.g. ['.pdf', '.png']. */
  accept?: string[];
  max_bytes?: number;
}

/** One form step. Non-locked steps carry options (exact keys
 * {id,title,decide,options} + optional preselected); a locked step carries
 * exactly {id,title,decide,locked:true,answer} and NO options — the server
 * composes its recorded answer itself, so a client can never alter it. */
export interface FormStepOption {
  label: string;
  note: string;
}

export interface FormStep {
  id: string;
  title: string;
  decide: string;
  options?: FormStepOption[];
  preselected?: string;
  locked?: true;
  answer?: string;
}

export interface FormParams {
  steps: FormStep[];
}

export type InputRequestParams =
  | SecretParams
  | TextParams
  | ChoiceParams
  | ConfirmParams
  | OauthParams
  | FileParams
  | FormParams;

export type InputRequest =
  | { kind: 'secret'; prompt: string; params: SecretParams }
  | { kind: 'text'; prompt: string; params: TextParams }
  | { kind: 'choice'; prompt: string; params: ChoiceParams }
  | { kind: 'oauth'; prompt: string; params: OauthParams }
  | { kind: 'file'; prompt: string; params: FileParams }
  | { kind: 'confirm'; prompt: string; params: ConfirmParams }
  | { kind: 'form'; prompt: string; params: FormParams };

/** `error` is the technical string; `message`, when present, is the same
 *  refusal in plain words for the operator (answer refusals only). */
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string; message?: string };

/**
 * Exact allowed param keys per kind (§4). Anything outside the kind's set
 * rejects — this is what makes a model-supplied `auth_url` impossible: it is
 * not a key of the oauth param set, so it cannot pass validation.
 */
const PARAM_KEYS: Record<InputKind, readonly string[]> = {
  secret: ['placeholder'],
  text: ['placeholder', 'multiline'],
  choice: ['options'],
  confirm: [],
  oauth: ['provider', 'user_code', 'confirmable'],
  file: ['accept', 'max_bytes'],
  form: ['steps'],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Shared field validators. Each returns an error string or null. */
function checkPrompt(value: unknown): string | null {
  if (typeof value !== 'string') return 'prompt must be a string';
  if (value.length < 1 || value.length > INPUT_LIMITS.PROMPT_MAX) {
    return `prompt must be 1..${INPUT_LIMITS.PROMPT_MAX} chars`;
  }
  return null;
}

function checkPlaceholder(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > INPUT_LIMITS.PLACEHOLDER_MAX) {
    return `placeholder must be a string of at most ${INPUT_LIMITS.PLACEHOLDER_MAX} chars`;
  }
  return null;
}

/** `^[a-z0-9][a-z0-9-]{0,39}$` — the form step-id family (request-id shaped). */
const FORM_STEP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * The `form` steps validator (§ "The form contract"). Exact-key checks at every
 * level — request params, step, option — with an error string for every
 * rejection; hostile input never throws.
 */
function checkFormSteps(value: unknown): string | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > INPUT_LIMITS.FORM_STEPS_MAX) {
    return `params.steps must be an array of 1..${INPUT_LIMITS.FORM_STEPS_MAX} steps`;
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const step = value[i];
    const where = `params.steps[${i}]`;
    if (!isPlainObject(step)) return `${where} must be an object`;
    const stepKeys = Object.keys(step);
    const isLocked = step['locked'] !== undefined;
    if (isLocked) {
      if (step['locked'] !== true) return `${where}.locked must be true`;
      const allowed = ['id', 'title', 'decide', 'locked', 'answer'];
      for (const key of stepKeys) {
        if (!allowed.includes(key)) return `${where}: unknown field "${key}" for a locked step`;
      }
    } else {
      const allowed = ['id', 'title', 'decide', 'options', 'preselected'];
      for (const key of stepKeys) {
        if (!allowed.includes(key)) return `${where}: unknown field "${key}"`;
      }
    }
    const id = step['id'];
    if (typeof id !== 'string' || !FORM_STEP_ID_PATTERN.test(id)) {
      return `${where}.id must match ^[a-z0-9][a-z0-9-]{0,39}$`;
    }
    if (seenIds.has(id)) return `${where}.id "${id}" is not unique`;
    seenIds.add(id);
    for (const [key, max] of [['title', INPUT_LIMITS.FORM_STEP_TITLE_MAX], ['decide', INPUT_LIMITS.FORM_STEP_DECIDE_MAX]] as const) {
      const v = step[key];
      if (typeof v !== 'string' || v.length < 1 || v.length > max) {
        return `${where}.${key} must be a string of 1..${max} chars`;
      }
    }
    if (isLocked) {
      const answer = step['answer'];
      if (typeof answer !== 'string' || answer.length < 1 || answer.length > INPUT_LIMITS.FORM_STEP_DECIDE_MAX) {
        return `${where}.answer must be a string of 1..${INPUT_LIMITS.FORM_STEP_DECIDE_MAX} chars`;
      }
      if (step['options'] !== undefined || step['preselected'] !== undefined) {
        return `${where}: a locked step carries no options`;
      }
      continue;
    }
    const options = step['options'];
    if (!Array.isArray(options) || options.length < 1 || options.length > INPUT_LIMITS.CHOICE_OPTIONS_MAX) {
      return `${where}.options must be an array of 1..${INPUT_LIMITS.CHOICE_OPTIONS_MAX} options`;
    }
    const labels: string[] = [];
    for (let j = 0; j < options.length; j++) {
      const opt = options[j];
      if (!isPlainObject(opt)) return `${where}.options[${j}] must be an object`;
      for (const key of Object.keys(opt)) {
        if (key !== 'label' && key !== 'note') return `${where}.options[${j}]: unknown field "${key}"`;
      }
      const label = opt['label'];
      const note = opt['note'];
      if (typeof label !== 'string' || label.length < 1 || label.length > INPUT_LIMITS.CHOICE_OPTION_MAX) {
        return `${where}.options[${j}].label must be a string of 1..${INPUT_LIMITS.CHOICE_OPTION_MAX} chars`;
      }
      if (typeof note !== 'string' || note.length < 1 || note.length > INPUT_LIMITS.FORM_OPTION_NOTE_MAX) {
        return `${where}.options[${j}].note must be a string of 1..${INPUT_LIMITS.FORM_OPTION_NOTE_MAX} chars`;
      }
      labels.push(label);
    }
    const preselected = step['preselected'];
    if (preselected !== undefined && !labels.includes(preselected as string)) {
      return `${where}.preselected must equal exactly one option label`;
    }
  }
  if (JSON.stringify(value).length > INPUT_LIMITS.FORM_STEPS_JSON_MAX) {
    return `params.steps must serialize to at most ${INPUT_LIMITS.FORM_STEPS_JSON_MAX} chars`;
  }
  return null;
}

function checkParamsForKind(kind: InputKind, params: Record<string, unknown>): string | null {
  const allowed = PARAM_KEYS[kind];
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) return `params: unknown field "${key}" for kind "${kind}"`;
  }
  switch (kind) {
    case 'secret': {
      if (params['placeholder'] !== undefined) {
        const err = checkPlaceholder(params['placeholder']);
        if (err) return err;
      }
      return null;
    }
    case 'text': {
      if (params['placeholder'] !== undefined) {
        const err = checkPlaceholder(params['placeholder']);
        if (err) return err;
      }
      if (params['multiline'] !== undefined && typeof params['multiline'] !== 'boolean') {
        return 'params.multiline must be a boolean';
      }
      return null;
    }
    case 'choice': {
      const options = params['options'];
      if (!Array.isArray(options) || options.length < 1 || options.length > INPUT_LIMITS.CHOICE_OPTIONS_MAX) {
        return `params.options must be an array of 1..${INPUT_LIMITS.CHOICE_OPTIONS_MAX} options`;
      }
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        if (typeof opt !== 'string' || opt.length < 1 || opt.length > INPUT_LIMITS.CHOICE_OPTION_MAX) {
          return `params.options[${i}] must be a string of 1..${INPUT_LIMITS.CHOICE_OPTION_MAX} chars`;
        }
      }
      return null;
    }
    case 'confirm':
      return null;
    case 'oauth': {
      const provider = params['provider'];
      if (typeof provider !== 'string' || !(OAUTH_PROVIDERS as readonly string[]).includes(provider)) {
        return `params.provider must be one of ${OAUTH_PROVIDERS.join(', ')}`;
      }
      const userCode = params['user_code'];
      if (userCode !== undefined) {
        if (typeof userCode !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{3,15}$/.test(userCode)) {
          return 'params.user_code must be 4..16 chars of A-Z, a-z, 0-9 and -';
        }
      }
      if (params['confirmable'] !== undefined && typeof params['confirmable'] !== 'boolean') {
        return 'params.confirmable must be a boolean';
      }
      return null;
    }
    case 'file': {
      const accept = params['accept'];
      if (accept !== undefined) {
        if (!Array.isArray(accept) || accept.length < 1 || accept.length > INPUT_LIMITS.FILE_ACCEPT_MAX) {
          return `params.accept must be an array of 1..${INPUT_LIMITS.FILE_ACCEPT_MAX} dot-extensions`;
        }
        for (let i = 0; i < accept.length; i++) {
          const ext = accept[i];
          if (typeof ext !== 'string' || !ext.startsWith('.') || ext.length < 2) {
            return `params.accept[${i}] must be a dot-extension like ".pdf"`;
          }
        }
      }
      const maxBytes = params['max_bytes'];
      if (maxBytes !== undefined) {
        if (!Number.isInteger(maxBytes) || (maxBytes as number) < 1 ||
          (maxBytes as number) > INPUT_LIMITS.FILE_MAX_BYTES_MAX) {
          return `params.max_bytes must be an integer of 1..${INPUT_LIMITS.FILE_MAX_BYTES_MAX}`;
        }
      }
      return null;
    }
    case 'form': {
      return checkFormSteps(params['steps']);
    }
  }
}

/**
 * Validate a widget input request (§4). Hand-rolled exact-key checks in the
 * `validateKeyboardRequest` style: unknown kinds, unknown fields, oversize
 * copy and wrong types all reject with an error string; nothing throws, no
 * matter how hostile the input.
 */
export function validateInputRequest(input: unknown): ValidationResult<InputRequest> {
  if (!isPlainObject(input)) return { ok: false, error: 'input request must be an object' };
  const allowedTop = ['kind', 'prompt', 'params'];
  for (const key of Object.keys(input)) {
    if (!allowedTop.includes(key)) return { ok: false, error: `unknown field "${key}"` };
  }
  const kind = input['kind'];
  if (typeof kind !== 'string' || !(INPUT_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, error: `kind must be one of ${INPUT_KINDS.join(', ')}` };
  }
  const promptError = checkPrompt(input['prompt']);
  if (promptError) return { ok: false, error: promptError };
  if (!isPlainObject(input['params'])) return { ok: false, error: 'params must be an object' };
  const paramsError = checkParamsForKind(kind as InputKind, input['params']);
  if (paramsError) return { ok: false, error: paramsError };
  return {
    ok: true,
    value: {
      kind,
      prompt: input['prompt'] as string,
      params: input['params'],
    } as InputRequest,
  };
}

// ---------------------------------------------------------------------------
// Per-kind answer shapes (§4 answer column) + the fixed submission ack
// ---------------------------------------------------------------------------

export type SecretAnswer = { value: string };
export type TextAnswer = { value: string };
export type ChoiceAnswer = { value: string };
export type ConfirmAnswer = { confirmed: boolean };
/** oauth has no VALUE answer — a `confirmable` request closes with a fixed
 * `{confirmed: true}` (the Done button); a non-confirmable one auto-answers
 * when the minted session resolves and never accepts a user answer at all. */
export type OauthAnswer = { confirmed: true };

/** form's wire answer: the client sends ONLY non-locked steps; the server
 * composes locked steps' recorded answers itself at validation time.
 * `answers` carries text/label values keyed by step id; `files` carries
 * file-upload pointers keyed by step id (each step has one or the other). */
export type FormAnswer = { answers: Record<string, string>; files: Record<string, string> };

export type InputAnswer =
  | (SecretAnswer & { kind: 'secret' })
  | (TextAnswer & { kind: 'text' })
  | (ChoiceAnswer & { kind: 'choice' })
  | (ConfirmAnswer & { kind: 'confirm' })
  | (OauthAnswer & { kind: 'oauth' })
  | (FormAnswer & { kind: 'form', value: string });

/** The API's fixed answer-ack — it never echoes a submitted value. */
export type AnswerAck = { ok: true; status: 'answered' };

// Plain-words refusals for what the operator typed or left empty.
const EMPTY_VALUE_MESSAGE = 'Please type or record an answer before sending.';

function tooLong(subject: string, length: number, max: number): string {
  return `${subject} is too long: ${length.toLocaleString('en-US')} characters, the limit is ${max.toLocaleString('en-US')}.`;
}

/** The step as the card names it: its title, cut to 60 chars. */
function stepName(step: FormStep | undefined): string {
  const text = step?.title || step?.decide;
  if (!text) return 'one step';
  return `"${text.length > 60 ? `${text.slice(0, 60)}…` : text}"`;
}

function unansweredStep(step: FormStep | undefined): string {
  return `Please answer ${stepName(step)} before sending.`;
}

/**
 * Validate an operator's answer against its request (§4 answer column).
 * Exact-key checks again; a choice answer carries an offered option label or
 * the operator's own typed/recorded text, capped like a text value.
 */
export function validateInputAnswer(
  request: InputRequest,
  input: unknown
): ValidationResult<InputAnswer> {
  if (request.kind === 'oauth' && request.params.confirmable !== true) {
    return { ok: false, error: 'oauth requests have no user answer' };
  }
  if (request.kind === 'file') {
    // §4: a file answer is a multipart upload part, not a JSON answer body.
    return { ok: false, error: 'file answers are multipart uploads, not JSON answers' };
  }
  if (request.kind === 'form') {
    if (!isPlainObject(input)) return { ok: false, error: 'answer must be an object' };
    for (const key of Object.keys(input)) {
      if (key !== 'kind' && key !== 'answers' && key !== 'files') return { ok: false, error: `unknown field "${key}" in answer` };
    }
    if (input['kind'] !== 'form') {
      return { ok: false, error: `answer kind "${String(input['kind'])}" does not match request kind "form"` };
    }
    const answers = input['answers'];
    if (!isPlainObject(answers)) return { ok: false, error: 'answers must be an object' };
    const steps = request.params.steps;
    const stepIds = new Set(steps.map((s) => s.id));
    for (const key of Object.keys(answers)) {
      if (!stepIds.has(key)) return { ok: false, error: `unknown step "${key}" in form answers` };
      if (typeof answers[key] !== 'string' || (answers[key] as string).length < 1 ||
        (answers[key] as string).length > INPUT_LIMITS.FORM_ANSWER_MAX) {
        const given = answers[key];
        const step = steps.find((s) => s.id === key);
        return {
          ok: false,
          error: `form answer for step "${key}" must be a string of 1..${INPUT_LIMITS.FORM_ANSWER_MAX} chars`,
          // A non-string is a client bug, not something the operator can fix.
          message: typeof given !== 'string' ? undefined
            : given.length === 0 ? unansweredStep(step)
              : tooLong(`Your answer to ${stepName(step)}`, given.length, INPUT_LIMITS.FORM_ANSWER_MAX),
        };
      }
    }
    const filesRaw = input['files'];
    const filePointers: Record<string, string> = {};
    if (filesRaw !== undefined) {
      if (!isPlainObject(filesRaw)) return { ok: false, error: 'files must be an object' };
      for (const key of Object.keys(filesRaw)) {
        if (!stepIds.has(key)) return { ok: false, error: `unknown step "${key}" in form files` };
        if (typeof (filesRaw as Record<string, unknown>)[key] !== 'string' ||
          ((filesRaw as Record<string, string>)[key] as string).length < 1) {
          return { ok: false, error: `form file pointer for step "${key}" must be a non-empty string` };
        }
        filePointers[key] = (filesRaw as Record<string, string>)[key];
      }
    }
    // Canonical value: EVERY step id, locked answers composed server-side —
    // a client entry for a locked id is ignored, never stored. A non-locked
    // step may carry either a text answer (in `steps`) or a file pointer
    // (in `files`), never both.
    const canonical: Record<string, string> = {};
    for (const step of steps) {
      if (step.locked === true) {
        canonical[step.id] = step.answer as string;
        continue;
      }
      const entry = (answers as Record<string, unknown>)[step.id];
      if (typeof entry === 'string' && entry.length >= 1) {
        canonical[step.id] = entry;
      } else if (filePointers[step.id] !== undefined) {
        // File answer — recorded in files map, not in steps.
      } else {
        return { ok: false, error: `form answer for step "${step.id}" is missing`, message: unansweredStep(step) };
      }
    }
    return { ok: true, value: { kind: 'form', answers: answers as Record<string, string>, files: filePointers, value: JSON.stringify({ steps: canonical, files: filePointers }) } };
  }
  if (!isPlainObject(input)) return { ok: false, error: 'answer must be an object' };
  const expectedKeys =
    request.kind === 'confirm' || request.kind === 'oauth' ? ['kind', 'confirmed'] : ['kind', 'value'];
  for (const key of Object.keys(input)) {
    if (!expectedKeys.includes(key)) return { ok: false, error: `unknown field "${key}" in answer` };
  }
  if (input['kind'] !== request.kind) {
    return { ok: false, error: `answer kind "${String(input['kind'])}" does not match request kind "${request.kind}"` };
  }
  if (request.kind === 'confirm') {
    if (typeof input['confirmed'] !== 'boolean') {
      return { ok: false, error: 'confirmed must be a boolean' };
    }
    return { ok: true, value: { kind: 'confirm', confirmed: input['confirmed'] } };
  }
  if (request.kind === 'oauth') {
    if (input['confirmed'] !== true) {
      return {
        ok: false,
        error: 'confirmed must be true — an oauth request is only closed by completing it',
      };
    }
    return { ok: true, value: { kind: 'oauth', confirmed: true } };
  }
  const value = input['value'];
  if (typeof value !== 'string' || value.length < 1) {
    return {
      ok: false,
      error: 'value must be a non-empty string',
      message: value === '' ? EMPTY_VALUE_MESSAGE : undefined,
    };
  }
  if (request.kind === 'secret' && value.length > INPUT_LIMITS.SECRET_VALUE_MAX) {
    return {
      ok: false,
      error: `secret value must be at most ${INPUT_LIMITS.SECRET_VALUE_MAX} chars`,
      message: tooLong('Your answer', value.length, INPUT_LIMITS.SECRET_VALUE_MAX),
    };
  }
  if (request.kind === 'text' && value.length > INPUT_LIMITS.TEXT_VALUE_MAX) {
    return {
      ok: false,
      error: `text value must be at most ${INPUT_LIMITS.TEXT_VALUE_MAX} chars`,
      message: tooLong('Your answer', value.length, INPUT_LIMITS.TEXT_VALUE_MAX),
    };
  }
  // Type-or-record (operator 2026-11-27): a choice answer carries an offered
  // option label OR the operator's own typed/recorded words — the escape
  // field on every choice surface submits them here. Capped like a text
  // value; the worker-facing answer file keeps the same {kind:'value'} shape.
  if (request.kind === 'choice' && value.length > INPUT_LIMITS.TEXT_VALUE_MAX) {
    return {
      ok: false,
      error: `choice value must be at most ${INPUT_LIMITS.TEXT_VALUE_MAX} chars`,
      message: tooLong('Your answer', value.length, INPUT_LIMITS.TEXT_VALUE_MAX),
    };
  }
  return { ok: true, value: { kind: request.kind, value } };
}

// ---------------------------------------------------------------------------
// Telemetry event vocabulary (§5) — the 11 kinds the ledger SQL CHECK pins
// ---------------------------------------------------------------------------

export const TASK_EVENT_KINDS = [
  'task.received',
  'task.routed',
  'task.progress',
  'task.input_needed',
  'task.input_received',
  'task.result_ready',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'task.rerouted',
  'task.transcribed',
] as const;

export type TaskEventKind = (typeof TASK_EVENT_KINDS)[number];

export function isTaskEventKind(value: unknown): value is TaskEventKind {
  return typeof value === 'string' && (TASK_EVENT_KINDS as readonly string[]).includes(value);
}

/**
 * Fixed per-kind timeline fallback strings (§5 rendering rule): the PWA
 * renders `summary` when the model phrased one, else this kind's fixed
 * string. Owned here so renderer and ledger cannot disagree.
 */
export const EVENT_FALLBACK: Record<TaskEventKind, string> = {
  'task.received': 'Task received',
  'task.routed': 'Task routed to a topic',
  'task.progress': 'Progress update',
  'task.input_needed': 'Waiting for your input',
  'task.input_received': 'Your input was received',
  'task.result_ready': 'Result ready',
  'task.completed': 'Task completed',
  'task.failed': 'Task failed',
  'task.cancelled': 'Task cancelled',
  'task.rerouted': 'Task rerouted to another topic',
  'task.transcribed': 'Voice transcribed',
};

/** `summary` cap (§3 events table) — writers truncate to this. */
export const EVENT_SUMMARY_MAX = 200;

/** OS notification body preview cap (vi-77c9ccd3865e, 2026-09-14): a
 *  notification carries only a short preview — word-boundary cut to this
 *  length plus an ellipsis; the full text stays in the app. Mirrored as a
 *  literal in public/app.js (showNotif) and public/sw.js (push handler);
 *  pa's dispatcher keeps its own copy in pa/src/lib/web-push.ts. */
export const NOTIF_BODY_MAX = 140;

// ---------------------------------------------------------------------------
// Per-event payload shapes (§5 payload-keys table)
// ---------------------------------------------------------------------------

export interface TaskReceivedPayload {
  source?: 'voice' | 'text' | 'skill';
  chars?: number;
  /** v17: the producing skill's name on a source='skill' deliverable
   *  (emitted by task_complete.py --create). */
  skill?: string;
  /** v14: the failed task this task retries (thread Retry). */
  retry_of?: string;
  /** 2026-09-28: the reminder-resume writer's marker — the app hides this
   *  turn's request bubble (`system_turn` on the detail task entry) and never
   *  lets the machine prompt reach `latest_request_text`. A thread Retry of a
   *  system turn carries it too, since the retry's request_text is that same
   *  machine prompt. */
  origin?: 'system';
  /** WP-L readable triggers (2026-11-06): what this machine turn IS, in plain
   *  human language — the producer's one-line summary (condition_resume arms,
   *  the reminder-resume drains, watch expiry escalations). System-origin
   *  received payloads only; the PWA renders it in the request area (detail
   *  entry `trigger`) with SYSTEM_TURN_LABEL as the fallback. The machine
   *  prompt in request_text stays the worker-facing half — neither replaces
   *  the other. */
  trigger?: string;
  /** Phase B (WP-B11): the chat topic ('<chatId>_<threadId>') an operator
   *  message came from when it joined this app conversation; task_complete.py
   *  posts the answer back there too. */
  origin_topic?: string;
}

export interface TaskRoutedPayload {
  routed_to: string;
  reason?: string;
}

/** Failover worker attribution (2026-10-30): python owns this vocabulary —
 *  task_telemetry.py writes these shapes on task.progress events; the PWA
 *  renders them, never guesses a missing field. */
export interface WorkerAttribution {
  cli: string;
  model?: string;
  effort?: string;
}

/** The ONE line task_telemetry.py writes when a running task's worker
 *  changes: the new worker posts it, and `from_model`/`from_effort` snapshot
 *  the closing hop's recorded model/effort (the served model, D12). */
export interface WorkerSwitch {
  from: string;
  to: string;
  failover?: true;
  reason?: 'limit' | 'signin' | 'credit' | 'busy';
  from_model?: string;
  from_effort?: string;
}

/** D13 (rev 2.2, operator Q6): a free stack waterfall run's line; never
 *  present with `worker`; never stamps the row. */
export interface SubWorkerAttribution {
  run: string;
  cli?: string;
  model?: string;
}

export interface TaskProgressPayload {
  /** The worker's full plain-language progress update (phase word first when
   *  it signals one; 2026-10-18). The writer keeps a 2000-char runaway
   *  backstop (EVENT_PAYLOAD_LIMITS.STEP_MAX) that real 1-3-sentence updates
   *  never hit; the PWA clamps display above 80 chars (tap to expand). */
  step?: string;
  /** Phase-B marker (task_steer.py): how this task's steer was realized (V1). */
  steer_outcome?: SteerOutcome;
  /** Phase-B marker: this task was picked up (landed), alone or in a batch. */
  landed?: true;
  /** Phase-B landing marker: the first task of the landed batch. */
  batch_head?: string;
  /** Phase-B landing marker: every task of the landed batch, send order. */
  batch?: string[];
  /** Failover attribution (2026-10-30): the worker combination that wrote
   *  this event. */
  worker?: WorkerAttribution;
  /** Failover attribution (2026-10-30): the worker-change line. */
  worker_switch?: WorkerSwitch;
  /** D13: the free stack run that wrote this line. */
  sub_worker?: SubWorkerAttribution;
}

export interface TaskInputNeededPayload {
  request_id: string;
  kind: InputKind;
}

export interface TaskInputReceivedPayload {
  request_id: string;
  kind: InputKind;
}

/** Turn parts (2026-11-30): a part the running worker publishes on its turn
 *  before it closes — `task.result_ready`, no state change. Reader:
 *  src/turn-parts.ts; writer (task_complete.py non-closing part mode) lands
 *  with slice C and must twin TURN_PART_KEY_RE. A republish under the same
 *  key with a higher `rev` replaces the text in place. */
export interface TurnPartPayload {
  key: string;
  rev?: number;
  text: string;
  title?: string;
  for_task?: string;
}
export const TURN_PART_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export interface TaskResultReadyPayload {
  /** ≤200 chars. */
  preview?: string;
  part?: TurnPartPayload;
}

export interface TaskCompletedPayload {
  result_chars?: number;
  /** Non-empty only when the worker attached result artifacts via `--attach` (AI-244). */
  attachments?: string[];
  /** AI-234: quick-reply chip labels the worker emitted in the same call as
   *  the answer. Mirrors the `tasks.suggested_items` column; audit-only on the
   *  event (the PWA renders off the task row, not events). Plain product
   *  language only (sanitizeSuggestedItems drops non-plain entries). */
  suggested_items?: string[];
  /** P1 (2026-09-15): true when the same call stored structured answer JSON in
   *  `tasks.result_structured` (schema v12). A flag, not the payload — the
   *  event says the column landed; the PWA reads the task row. */
  result_structured?: boolean;
  /** v17: the producing skill's name on a skill deliverable (audit parity
   *  with the tasks.skill column). */
  skill?: string;
}

export interface TaskFailedPayload {
  /** Required, ≤300 chars. */
  reason: string;
  /** Failover attribution (2026-10-30): the worker combination that was
   *  serving when the task failed. */
  worker?: WorkerAttribution;
  /** v17: the producing skill's name on a failed skill deliverable (audit
   *  parity with the tasks.skill column). */
  skill?: string;
}

export interface TaskCancelledPayload {
  by?: 'operator';
  /** One live question per conversation: the newer task that superseded this one. */
  superseded_by?: string;
  /** Phase B (V4): the newer message that redirected this task. */
  redirected_by?: string;
  /** Phase B (V5): the newer task this waiting message was started as. */
  started_instead_as?: string;
}

export interface TaskReroutedPayload {
  from: string;
  to: string;
  reason?: string;
}

export interface TaskTranscribedPayload {
  chars?: number;
  engine?: string;
}

/** Payload caps from the §5 table (workers' writers enforce; TS mirrors). */
export const EVENT_PAYLOAD_LIMITS = {
  STEP_MAX: 2000,
  PREVIEW_MAX: 200,
  FAILED_REASON_MAX: 300,
} as const;

export interface TaskEventPayloadByKind {
  'task.received': TaskReceivedPayload;
  'task.routed': TaskRoutedPayload;
  'task.progress': TaskProgressPayload;
  'task.input_needed': TaskInputNeededPayload;
  'task.input_received': TaskInputReceivedPayload;
  'task.result_ready': TaskResultReadyPayload;
  'task.completed': TaskCompletedPayload;
  'task.failed': TaskFailedPayload;
  'task.cancelled': TaskCancelledPayload;
  'task.rerouted': TaskReroutedPayload;
  'task.transcribed': TaskTranscribedPayload;
}

/** A telemetry event row as the API serves it (§5: ref_id + ts on every row). */
export interface TaskEventRow {
  event_id: number;
  tenant_id: string;
  task_id: string;
  ref_id: string;
  kind: TaskEventKind;
  summary: string | null;
  payload: Record<string, unknown>;
  ts: string;
}

// ---------------------------------------------------------------------------
// Phase-B steer/queue vocabulary (unified routing brain phase-B spec §2.3).
// Python twin: scripts/task_steer.py (tests/test_task_steer.py pins every
// string byte-equal); app twin: public/app.js (src/tests/steer-queue-ui.test.ts).
// ---------------------------------------------------------------------------

export const STEER_OUTCOMES = ['redirected', 'queued', 'queued-instead', 'started'] as const;
export type SteerOutcome = (typeof STEER_OUTCOMES)[number];
/** The create response's word: no realizer has run yet (phase-B B-D11). */
export const STEER_OUTCOME_PENDING = 'pending';
/** answerAndResume's steer mode (B-D13): never folded, redirected or given an outcome. */
export const ANSWER_STEER_MODE = 'answer';

export const STEER_OUTCOME_SUMMARIES: Readonly<Record<SteerOutcome, string>> = {
  redirected: 'Took over from your earlier message',
  queued: 'Waiting for the current task — next up',
  'queued-instead': 'Couldn’t interrupt — queued instead',
  started: 'The earlier work had already finished — started right away',
};
export const REDIRECTED_CANCEL_SUMMARY = 'Redirected by your next message';
export const SUPERSEDED_CANCEL_SUMMARY = 'Superseded by a newer request in this conversation.';
export const BATCH_LANDED_SUMMARY = 'Picked up together with your other messages';
export const SINGLE_LANDED_SUMMARY = 'Picked up — the earlier task finished';
export const TURN_GROUP_SUMMARY = 'Answered together with your other messages in one reply';
/** WP-FOLD (2026-11-10): the interrupt steer's supersede fires ~seconds before
 *  anything starts — the old "Started now instead" wording claimed a start
 *  that had not happened. State the truth without timing claims. */
export const STARTED_INSTEAD_CANCEL_SUMMARY = 'Answered together with the newer message';

/** Bulk redirect (operator ruling 2026-12-07, "carry the text"): the header
 *  over a redirect carrier's ABSORBED request text — every folded prompt's
 *  words oldest first, then the clicked prompt's own, joined by a blank line.
 *  Byte twin of pa/src/lib/steer-compose.ts batchHeader (the ONE serial-batch
 *  vocabulary: T1) — the twin is deliberate, routes.ts must stay pa-free at
 *  import time (the lane-store regex precedent). Extend the pa copy in the
 *  same commit. */
export function redirectBatchHeader(n: number): string {
  return `[Batched: ${n} messages, in the order they were sent]`;
}

/** True for a phase-B marker payload (a steer outcome or a landing). */
export function isSteerMarker(payload: unknown): boolean {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const p = payload as Record<string, unknown>;
  return typeof p.steer_outcome === 'string' || p.landed === true || typeof p.turn_group === 'string';
}

/** The WAITING rule's marker half (§2.3): this marker says queued / queued-instead. */
export function isWaitingMarker(payload: unknown): boolean {
  if (!isSteerMarker(payload)) return false;
  const o = (payload as Record<string, unknown>).steer_outcome;
  return o === 'queued' || o === 'queued-instead';
}

/** The task states the WAITING sub-state can sit on (§2.3): pre-run only. */
export const WAITING_TASK_STATES = ['received', 'routed'] as const;

/**
 * The ONE WAITING rule (§2.3): a received/routed task whose newest
 * steer/landing marker says queued or queued-instead. `waitingMarker` is that
 * marker verdict (taskStatusInputsFor's `waiting`, or isWaitingMarker of the
 * newest marker). public/app.js isWaitingTask is the browser twin, pinned by
 * tests/fixtures/steer-marker-cases.json in src/tests/sync-twins.test.ts.
 */
export function isWaitingTaskState(state: string, waitingMarker: boolean | undefined): boolean {
  return (WAITING_TASK_STATES as readonly string[]).includes(state) && waitingMarker === true;
}

/** The newest-marker scans' SQL pre-filter. LIKE only narrows; the parse decides. */
export const STEER_MARKER_PREFILTER_SQL =
  `(payload_json LIKE '%"steer_outcome"%' OR payload_json LIKE '%"landed"%')`;

/**
 * A steer outcome or landing marker: the markers the WAITING rule reads. A
 * turn_group-only payload is a turn marker, not one of these. Python twin:
 * scripts/task_steer.py newest_marker; browser twin: public/app.js
 * isWaitingTask. All three are pinned by tests/fixtures/steer-marker-cases.json.
 */
export function isSteerOrLandingMarker(payload: unknown): payload is Record<string, unknown> {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const p = payload as Record<string, unknown>;
  return typeof p.steer_outcome === 'string' || p.landed === true;
}

/** Newest marker wins: the index of the LAST steer/landing marker among
 *  payloads given oldest first (an unparseable payload is passed as null),
 *  or -1 when there is none. */
export function newestSteerMarkerIndex(payloadsOldestFirst: readonly unknown[]): number {
  for (let i = payloadsOldestFirst.length - 1; i >= 0; i--) {
    if (isSteerOrLandingMarker(payloadsOldestFirst[i])) return i;
  }
  return -1;
}

/** The newest steer/landing marker payload, or null. */
export function newestSteerMarker(payloadsOldestFirst: readonly unknown[]): Record<string, unknown> | null {
  const i = newestSteerMarkerIndex(payloadsOldestFirst);
  return i < 0 ? null : (payloadsOldestFirst[i] as Record<string, unknown>);
}

/** The body of a SQL IN (...) list of task-state names: 'a','b' (single
 *  quotes, comma, no spaces). Only for the closed state vocabulary: any other
 *  text throws, so user input can never reach it. */
export function sqlStateList(states: readonly string[]): string {
  for (const s of states) {
    if (!/^[a-z_]+$/.test(s)) throw new Error(`sqlStateList: not a state name: ${s}`);
  }
  return states.map((s) => `'${s}'`).join(',');
}
