import {
  listTasks,
  listRunningTasks,
  TOPIC_TASK_MAX_ATTEMPTS,
  addNote,
  listNotes,
  closeNote,
  noteDisplayText,
  TOPIC_NOTE_KEY_RE,
  TOPIC_TASK_ORIGIN_TASK_RE,
} from '../lib/topic-tasks.js';
import { appendTopicEvent, readTopicEvents, resolveTopicKey, TOPIC_EVENT_KINDS, type TopicEventKind } from '../lib/topic-events.js';
import { deliverFollowUp, type FollowUpDeps } from '../lib/operator-follow-up.js';

/**
 * `pa topic-task` / `pa topic-note` / `pa topic-events` — topic-task handover
 * CLI (pa/src/lib/topic-tasks.ts owns the record shapes and validation).
 *
 * A thin CLI shell over `pa/src/lib/topic-tasks.ts` + `pa/src/lib/topic-events.ts`.
 * Notes live in the unified topic store (operator directive 2026-09-03,
 * retiring the per-topic `SHORT-TERM.md` markdown index) — this file has no
 * file I/O of its own for notes; `addNote`/`listNotes`/`closeNote` own it.
 *
 * Arg style follows pa/src/commands/watch.ts.
 *
 * Exit codes: 0 success (a follow-up turn started, or an identical one was
 * already delivered) · 2 usage/argument error (unknown flag, missing
 * subcommand, bad key/date format) · 3 rejected or not delivered (invalid
 * prompt/title, unknown or ambiguous topic key, duplicate/missing note key, a
 * follow-up card or turn that did not start).
 */

const TASK_USAGE = `Usage:
  pa topic-task add <chatId>_<threadId> --title "<text>" --prompt "<text>" [--created-by <s>] [--origin-task <vi-id> | --new-conversation]  Start a follow-up: from inside a voice task it continues that conversation as a new turn; elsewhere it opens an app card in that lane plus a turn that runs the prompt. --origin-task names the conversation explicitly; --new-conversation opens a separate conversation instead (genuinely different work). --worker/--model are accepted and ignored
  pa topic-task list <topicKey>    List a topic's queued + in-flight (running/parked) tasks`;

const NOTE_USAGE = `Usage:
  pa topic-note add <topicKey> "<text>" [--key <k>] [--expires YYYY-MM-DD]  Add an OPEN note to the topic's store
  pa topic-note list <topicKey>    List the topic's notes (OPEN and DONE)
  pa topic-note close <topicKey> <key>  Flip an OPEN note to DONE`;

const EVENTS_USAGE = `Usage:
  pa topic-events <topicKey>    Show the topic's event log (newest last, last 20)
  pa topic-events add <topicKey> --kind area_proposed --ref <id> --detail "<text>"  Append one event`;

interface ParsedFlags {
  values: Record<string, string>;
  positionals: string[];
  unknown: string[];
}

function parseFlags(args: string[], known: Set<string>): ParsedFlags {
  const values: Record<string, string> = {};
  const positionals: string[] = [];
  const unknown: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      if (!known.has(arg)) {
        unknown.push(arg);
        continue;
      }
      // `--new-conversation` is a boolean flag: it takes no value and must not
      // consume the following token.
      if (arg === '--new-conversation') {
        values[arg] = 'true';
        continue;
      }
      values[arg] = args[++i];
      continue;
    }
    positionals.push(arg);
  }

  return { values, positionals, unknown };
}

async function resolveTopicArg(arg: string | undefined): Promise<{ chatId: number; threadId: number } | null> {
  if (!arg) return null;
  return resolveTopicKey(arg);
}

// ---------------------------------------------------------------------------
// pa topic-task
// ---------------------------------------------------------------------------

async function taskAddSubcommand(args: string[], deps?: FollowUpDeps): Promise<number> {
  const parsed = parseFlags(args, new Set(['--title', '--prompt', '--created-by', '--worker', '--model', '--origin-task', '--new-conversation']));
  if (parsed.unknown.length > 0 || parsed.positionals.length !== 1) {
    console.error(TASK_USAGE);
    if (parsed.unknown.length > 0) console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const title = parsed.values['--title'];
  const prompt = parsed.values['--prompt'];
  if (title === undefined || prompt === undefined) {
    console.error(TASK_USAGE);
    console.error('Error: --title and --prompt are required');
    return 2;
  }

  const topic = await resolveTopicArg(parsed.positionals[0]);
  if (!topic) {
    console.error(`Error: unknown or ambiguous topic key: ${parsed.positionals[0]}`);
    return 3;
  }

  if (parsed.values['--worker'] !== undefined || parsed.values['--model'] !== undefined) {
    console.error('Note: --worker/--model are ignored: the routing brain picks the worker for follow-up turns');
  }

  const explicitOrigin = parsed.values['--origin-task'];
  const separate = parsed.values['--new-conversation'] !== undefined;
  if (separate && explicitOrigin !== undefined) {
    console.error(TASK_USAGE);
    console.error('Error: --new-conversation and --origin-task cannot be combined');
    return 2;
  }
  // Same-thread default (operator ruling 2026-12-06): a follow-up queued from
  // inside a voice task continues THAT conversation as a new turn — no card, no
  // new thread — unless the caller says it is genuinely different work. A
  // non-vi PA_TASK_ID (skill-task/thread ids from other executors) is ignored
  // with a note, never fatal, exactly as `pa watch add` treats it.
  let originTask: string | undefined = separate ? undefined : explicitOrigin;
  if (originTask === undefined && !separate && process.env.PA_TASK_ID !== undefined) {
    const envId = process.env.PA_TASK_ID;
    if (TOPIC_TASK_ORIGIN_TASK_RE.test(envId)) originTask = envId;
    else console.error(`Note: ignoring PA_TASK_ID=${envId} — not a vi-<12 hex> task id.`);
  }
  const result = await deliverFollowUp(
    {
      key: `${topic.chatId}_${topic.threadId}`,
      title,
      prompt,
      createdBy: parsed.values['--created-by'] ?? 'cli',
      ...(originTask !== undefined ? { originTask } : {}),
      mode: 'run',
    },
    deps,
  );

  switch (result.status) {
    case 'invalid':
      console.error(`Error: ${result.error}`);
      return 3;
    case 'started':
      if (originTask !== undefined && explicitOrigin === undefined) {
        console.error('Note: continuing this conversation; pass --new-conversation to start a separate one.');
      }
      console.log(
        originTask !== undefined
          ? `Started a follow-up turn in conversation ${result.conversationId}`
          : `Started follow-up ${result.conversationId} in ${result.deliverKey}`,
      );
      return 0;
    case 'deduped':
      console.log('Already delivered (deduped)');
      return 0;
    case 'not-delivered':
      console.error(`Error: follow-up card not delivered (${result.delivery.reason})`);
      return 3;
    case 'turn-failed':
      console.error(`Error: follow-up turn did not start (conversation ${result.conversationId || 'unknown'})`);
      return 3;
    default:
      // 'card' is only produced in card mode, which this command never requests.
      console.error('Error: unexpected follow-up result');
      return 3;
  }
}

async function taskListSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, new Set());
  if (parsed.unknown.length > 0 || parsed.positionals.length !== 1) {
    console.error(TASK_USAGE);
    if (parsed.unknown.length > 0) console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const topic = await resolveTopicArg(parsed.positionals[0]);
  if (!topic) {
    console.error(`Error: unknown or ambiguous topic key: ${parsed.positionals[0]}`);
    return 3;
  }

  const [tasks, running] = await Promise.all([
    listTasks(topic.chatId, topic.threadId),
    listRunningTasks(topic.chatId, topic.threadId),
  ]);
  if (tasks.length === 0 && running.length === 0) {
    console.log(`No queued or in-flight tasks for ${parsed.positionals[0]}.`);
    return 0;
  }
  for (const t of tasks) {
    const pin = t.worker ? `, pin ${t.worker}` : '';
    const origin = t.origin_task_id ? `, origin ${t.origin_task_id}` : '';
    console.log(`${t.id}  ${t.title}  (queued ${t.created_at}, by ${t.created_by}${pin}${origin})`);
  }
  // In-flight lines use the SAME grammar the bot injects into worker prompts
  // (context.ts's open-items section): `- <id> — <title> (<status>, attempt n/3)`.
  for (const r of running) {
    console.log(`- ${r.id} — ${r.title} (${r.status}, attempt ${r.attempts}/${TOPIC_TASK_MAX_ATTEMPTS})`);
  }
  return 0;
}

export async function topicTaskCommand(args: string[], deps?: FollowUpDeps): Promise<number> {
  switch (args[0]) {
    case 'add':
      return taskAddSubcommand(args.slice(1), deps);
    case 'list':
      return taskListSubcommand(args.slice(1));
    default:
      console.error(TASK_USAGE);
      return 2;
  }
}

// ---------------------------------------------------------------------------
// pa topic-note
// ---------------------------------------------------------------------------

async function noteAddSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, new Set(['--key', '--expires']));
  if (parsed.unknown.length > 0 || parsed.positionals.length !== 2) {
    console.error(NOTE_USAGE);
    if (parsed.unknown.length > 0) console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const topicKey = parsed.positionals[0];
  const text = parsed.positionals[1];

  const topic = await resolveTopicArg(topicKey);
  if (!topic) {
    console.error(`Error: unknown or ambiguous topic key: ${topicKey}`);
    return 3;
  }

  // --key/--expires shape is a usage error (exit 2); the store validates text
  // and duplicate keys itself (exit 3).
  if (parsed.values['--key'] !== undefined && !TOPIC_NOTE_KEY_RE.test(parsed.values['--key'])) {
    console.error('Error: --key must match ^[a-z0-9][a-z0-9-]{0,39}$');
    return 2;
  }
  if (parsed.values['--expires'] !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(parsed.values['--expires'])) {
    console.error('Error: --expires must be a date like 2026-09-30');
    return 2;
  }

  let result: { key: string };
  try {
    result = await addNote(topic.chatId, topic.threadId, {
      text,
      ...(parsed.values['--key'] !== undefined ? { key: parsed.values['--key'] } : {}),
      ...(parsed.values['--expires'] !== undefined ? { expires: parsed.values['--expires'] } : {}),
    });
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    return 3;
  }

  try {
    await appendTopicEvent(topic.chatId, topic.threadId, { kind: 'note_added', ref: result.key, detail: text });
  } catch (err) {
    console.error(`Warning: added ${result.key} but failed to write the note_added event: ${(err as Error).message}`);
  }

  console.log(`Added ${result.key} (OPEN)`);
  return 0;
}

async function noteListSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, new Set());
  if (parsed.unknown.length > 0 || parsed.positionals.length !== 1) {
    console.error(NOTE_USAGE);
    if (parsed.unknown.length > 0) console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const topic = await resolveTopicArg(parsed.positionals[0]);
  if (!topic) {
    console.error(`Error: unknown or ambiguous topic key: ${parsed.positionals[0]}`);
    return 3;
  }

  const notes = await listNotes(topic.chatId, topic.threadId);
  if (notes.length === 0) {
    console.log(`No notes for ${parsed.positionals[0]}.`);
    return 0;
  }
  for (const n of notes) {
    console.log(`${n.status} ${n.key} — ${noteDisplayText(n)}`);
  }
  return 0;
}

async function noteCloseSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, new Set());
  if (parsed.unknown.length > 0 || parsed.positionals.length !== 2) {
    console.error(NOTE_USAGE);
    if (parsed.unknown.length > 0) console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const topic = await resolveTopicArg(parsed.positionals[0]);
  if (!topic) {
    console.error(`Error: unknown or ambiguous topic key: ${parsed.positionals[0]}`);
    return 3;
  }

  const key = parsed.positionals[1];
  try {
    await closeNote(topic.chatId, topic.threadId, key);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    return 3;
  }

  console.log(`Closed ${key}`);
  return 0;
}

export async function topicNoteCommand(args: string[]): Promise<number> {
  switch (args[0]) {
    case 'add':
      return noteAddSubcommand(args.slice(1));
    case 'list':
      return noteListSubcommand(args.slice(1));
    case 'close':
      return noteCloseSubcommand(args.slice(1));
    default:
      console.error(NOTE_USAGE);
      return 2;
  }
}

// ---------------------------------------------------------------------------
// pa topic-events
// ---------------------------------------------------------------------------

/** `pa topic-events add <topicKey> --kind <k> [--ref <id>] [--detail "<text>"]`
 *  (fixed-taxonomy wave, phase 4, §4.5). Validation: --kind accepts exactly
 *  the closed enum; an unknown kind or an unusable topicKey is a usage error
 *  (exit 2); a throw out of appendTopicEvent's own validator/store (exit 3).
 *  The fixed-taxonomy emitters call this for `area_proposed` — the proposal
 *  is advisory, so callers wrap it best-effort. */
async function eventsAddSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, new Set(['--kind', '--ref', '--detail']));
  if (parsed.unknown.length > 0 || parsed.positionals.length !== 1) {
    console.error(EVENTS_USAGE);
    if (parsed.unknown.length > 0) console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const kind = parsed.values['--kind'];
  if (kind === undefined || typeof kind !== 'string' || !(TOPIC_EVENT_KINDS as readonly string[]).includes(kind)) {
    console.error(EVENTS_USAGE);
    console.error(`Error: --kind must be one of: ${TOPIC_EVENT_KINDS.join(', ')}`);
    return 2;
  }

  const topicKey = parsed.positionals[0];
  const topic = await resolveTopicArg(topicKey);
  if (!topic) {
    console.error(`Error: unknown or ambiguous topic key: ${topicKey}`);
    return 2;
  }

  try {
    await appendTopicEvent(topic.chatId, topic.threadId, {
      kind: kind as TopicEventKind,
      ...(parsed.values['--ref'] !== undefined ? { ref: parsed.values['--ref'] } : {}),
      ...(parsed.values['--detail'] !== undefined ? { detail: parsed.values['--detail'] } : {}),
    });
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    return 3;
  }

  console.log(`Added ${kind} event to ${topicKey}`);
  return 0;
}

export async function topicEventsCommand(args: string[]): Promise<number> {
  if (args[0] === 'add') {
    return eventsAddSubcommand(args.slice(1));
  }
  const parsed = parseFlags(args, new Set());
  if (parsed.unknown.length > 0 || parsed.positionals.length !== 1) {
    console.error(EVENTS_USAGE);
    if (parsed.unknown.length > 0) console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const topic = await resolveTopicArg(parsed.positionals[0]);
  if (!topic) {
    console.error(`Error: unknown or ambiguous topic key: ${parsed.positionals[0]}`);
    return 3;
  }

  const events = await readTopicEvents(topic.chatId, topic.threadId);
  if (events.length === 0) {
    console.log(`No events for ${parsed.positionals[0]}.`);
    return 0;
  }
  for (const e of events) {
    // Newest LAST — the file is chronological and is printed in file order.
    console.log(`${e.ts} ${e.kind} ref=${e.ref ?? '-'} ${e.detail}`.trimEnd());
  }
  return 0;
}
