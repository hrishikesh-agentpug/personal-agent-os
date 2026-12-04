import {
  addWatchJob,
  listWatchJobs,
  cancelWatchJob,
  MAX_ACTIVE_WATCHES,
  MEMBER_WATCH_CHAT_ID,
} from '../lib/watch-jobs.js';
import type { WatchCheck, WatchInput, WatchJob } from '../lib/watch-jobs.js';
import { resolveNotifyTopic } from '../lib/notify.js';
import { TOPIC_TASK_ORIGIN_TASK_RE } from '../lib/topic-tasks.js';
import { isMemberRole, MEMBER_REFUSAL_TEXT } from '../lib/member-gate.js';
import { memberTenantId, memberTaskIds, isInsideMemberSpace } from '../lib/member-scope.js';

/**
 * `pa watch add|list|rm` (AI-170 async-watch spec, 2026-08-31, §5).
 *
 * A thin CLI shell over `pa/src/lib/watch-jobs.ts` — all validation, the store,
 * and the tick engine live there. This file only parses argv, resolves the
 * report target (`--chat-id`/`--thread-id` or the default notify topic), and
 * renders output.
 *
 * Exit codes: 0 success · 2 usage/argument error (unknown flag, missing
 * subcommand, bad duration) · 3 rejected by the validator or the store
 * (invalid regex, cap reached, unknown id).
 */

const USAGE = `Usage:
  pa watch add --desc "<text>" --type <file_exists|file_gone|file_newer_than|file_contains|process_gone> [--path <p>] [--pattern <re>] [--pid <n>] [--since <iso>] [--deadline <dur>] [--interval <dur>] [--chat-id <id>] [--thread-id <n>] [--origin-task <vi-id>]
  pa watch list [--json]
  pa watch rm <id>
  pa watch re-register <id>

--origin-task <vi-id> attaches the completion report to the conversation that
registered the watch (a voice-inbox task id, ^vi-[0-9a-f]{12}$). Defaults to
$PA_TASK_ID when that is a vi- id, so a dispatched worker needs no flag.`;

const ADD_FLAGS = new Set([
  '--desc',
  '--type',
  '--path',
  '--pattern',
  '--pid',
  '--since',
  '--deadline',
  '--interval',
  '--chat-id',
  '--thread-id',
  '--origin-task',
]);

const LIST_FLAGS = new Set(['--json']);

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
      values[arg] = args[++i];
      continue;
    }
    positionals.push(arg);
  }

  return { values, positionals, unknown };
}

/** `/^(\d+)(s|m|h|d)$/` → milliseconds. Anything else (including a bare number) is `null`. */
function parseDuration(s: string): number | null {
  const m = /^(\d+)(s|m|h|d)$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  const unitMs = m[2] === 's' ? 1000 : m[2] === 'm' ? 60_000 : m[2] === 'h' ? 3_600_000 : 86_400_000;
  return n * unitMs;
}

/** Local equivalent of pa/src/commands/maintenance.ts's relativeTime — not exported from there
 *  (that file is not owned by this WP), and extended to handle a never-checked (null) row. */
function relativeTime(iso: string | null, nowMs: number = Date.now()): string {
  if (iso === null) return 'never';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return 'unknown';
  const diff = nowMs - t;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? 'ago' : 'from now';
  if (abs < 60_000) return `${Math.round(abs / 1000)}s ${suffix}`;
  if (abs < 3_600_000) return `${Math.round(abs / 60_000)}m ${suffix}`;
  if (abs < 86_400_000) return `${Math.round(abs / 3_600_000)}h ${suffix}`;
  return `${Math.round(abs / 86_400_000)}d ${suffix}`;
}

function describeCheck(check: WatchCheck): string {
  switch (check.type) {
    case 'file_exists':
    case 'file_gone':
      return `path=${check.path}`;
    case 'file_newer_than':
      return `path=${check.path} since=${check.sinceIso}`;
    case 'file_contains':
      return `path=${check.path} pattern=${check.pattern}`;
    case 'process_gone':
      return `pid=${check.pid}`;
    default:
      return '(unknown check)';
  }
}

async function addSubcommand(args: string[], env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): Promise<number> {
  const parsed = parseFlags(args, ADD_FLAGS);
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  let deadlineMs: number | undefined;
  if (parsed.values['--deadline'] !== undefined) {
    const d = parseDuration(parsed.values['--deadline']);
    if (d === null) {
      console.error('Error: --deadline must be a duration like 90s, 30m, 6h or 2d');
      return 2;
    }
    deadlineMs = d;
  }

  let intervalMs: number | undefined;
  if (parsed.values['--interval'] !== undefined) {
    const iv = parseDuration(parsed.values['--interval']);
    if (iv === null) {
      console.error('Error: --interval must be a duration like 90s, 30m, 6h or 2d');
      return 2;
    }
    intervalMs = iv;
  }

  if (isMemberRole(env)) return addMemberWatch(parsed, deadlineMs, intervalMs, env);
  let chatId = parsed.values['--chat-id'];
  if (chatId === undefined) {
    const t = await resolveNotifyTopic();
    chatId = t.chat_id;
  }
  if (!chatId) {
    console.error('Error: no chat id — pass --chat-id or set PA_ALERTS_CHAT_ID in ~/.pa/secrets.env');
    return 3;
  }
  const threadId = parsed.values['--thread-id'] !== undefined ? Number(parsed.values['--thread-id']) : 0;

  // Origin link (delivery-placement WP-01, 2026-10-27): the conversation that
  // registered this watch receives its completion card instead of the PWA
  // Inbox. An explicit flag is strict — a bad id is a usage error, never a
  // silent drop. The PA_TASK_ID default exists so a dispatched worker needs no
  // flag, but that variable is NOT always a voice-inbox id (the Telegram
  // executors stamp `t-<n>` skill-task ids and thread ids), so a non-vi value
  // is reported and ignored rather than failing the registration outright.
  const originRaw = parsed.values['--origin-task'];
  let originTaskId: string | undefined;
  if (originRaw !== undefined) {
    if (!TOPIC_TASK_ORIGIN_TASK_RE.test(originRaw)) {
      console.error('Error: --origin-task must be a voice-inbox task id matching ^vi-[0-9a-f]{12}$');
      return 2;
    }
    originTaskId = originRaw;
  } else if (process.env.PA_TASK_ID) {
    const envId = process.env.PA_TASK_ID;
    if (TOPIC_TASK_ORIGIN_TASK_RE.test(envId)) originTaskId = envId;
    else console.error(`Note: ignoring PA_TASK_ID=${envId} — not a vi-<12 hex> task id.`);
  }

  const pidRaw = parsed.values['--pid'];
  const input: WatchInput = {
    description: (parsed.values['--desc'] ?? '').trim(),
    check: {
      type: parsed.values['--type'] ?? '',
      path: parsed.values['--path'],
      pattern: parsed.values['--pattern'],
      sinceIso: parsed.values['--since'],
      pid: pidRaw !== undefined ? Number(pidRaw) : undefined,
    },
    intervalSeconds: intervalMs !== undefined ? intervalMs / 1000 : undefined,
    deadlineMinutes: deadlineMs !== undefined ? deadlineMs / 60_000 : undefined,
    source: { kind: 'cli', chatId, threadId, refId: null },
    ...(originTaskId ? { originTaskId } : {}),
  };

  const reg = await addWatchJob(input);
  if (reg.ok) {
    console.log(`Watch ${reg.watch.id} registered — reports to chat ${chatId} thread ${threadId}, deadline ${reg.watch.deadlineAt}.`);
    return 0;
  }
  console.error(`Error: ${reg.error}`);
  return 3;
}

/** Member capabilities wave (2026-11-30): a member registers a watch only for a
 *  task her dispatch serves, only on files inside her own notes folder, and it
 *  reports back into that conversation (WatchSource.tenantId). No operator chat
 *  id is read or printed. Refusals are the one plain member sentence. */
async function addMemberWatch(
  parsed: ParsedFlags,
  deadlineMs: number | undefined,
  intervalMs: number | undefined,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Promise<number> {
  const refuse = (): number => {
    console.error(MEMBER_REFUSAL_TEXT);
    return 2;
  };
  const tenantId = memberTenantId(env);
  const own = memberTaskIds(env);
  const originTaskId = parsed.values['--origin-task'] ?? own[0];
  if (tenantId === undefined || originTaskId === undefined || !own.includes(originTaskId)) return refuse();
  if (parsed.values['--chat-id'] !== undefined || parsed.values['--thread-id'] !== undefined) return refuse();
  const type = parsed.values['--type'] ?? '';
  const path = parsed.values['--path'];
  if (type.startsWith('file_') && (path === undefined || !isInsideMemberSpace(path, env))) return refuse();
  const pidRaw = parsed.values['--pid'];
  const input: WatchInput = {
    description: (parsed.values['--desc'] ?? '').trim(),
    check: {
      type,
      path,
      pattern: parsed.values['--pattern'],
      sinceIso: parsed.values['--since'],
      pid: pidRaw !== undefined ? Number(pidRaw) : undefined,
    },
    intervalSeconds: intervalMs !== undefined ? intervalMs / 1000 : undefined,
    deadlineMinutes: deadlineMs !== undefined ? deadlineMs / 60_000 : undefined,
    source: { kind: 'cli', chatId: MEMBER_WATCH_CHAT_ID, threadId: 0, refId: null, tenantId },
    originTaskId,
  };
  const reg = await addWatchJob(input);
  if (reg.ok) {
    console.log(`Watch ${reg.watch.id} registered — it reports back into this conversation, deadline ${reg.watch.deadlineAt}.`);
    return 0;
  }
  console.error(`Error: ${reg.error}`);
  return 3;
}

async function listSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, LIST_FLAGS);
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const all = await listWatchJobs();

  if (parsed.values['--json'] !== undefined || args.includes('--json')) {
    console.log(JSON.stringify(all, null, 2));
    return 0;
  }

  if (all.length === 0) {
    console.log('No watches registered.');
    return 0;
  }

  const active = all.filter((w: WatchJob) => w.status === 'active');
  console.log(`Active watches (${active.length}/${MAX_ACTIVE_WATCHES}):`);
  for (const w of active) {
    console.log(`${w.id}  [${w.check.type}]  ${w.description}`);
    console.log(`  check: ${describeCheck(w.check)}`);
    console.log(`  every ${w.intervalMs / 1000}s, deadline ${w.deadlineAt}`);
    console.log(`  last checked ${relativeTime(w.lastCheckedAt)} — ${w.lastObservation ?? 'never'}`);
    console.log(`  report to chat ${w.source.chatId} thread ${w.source.threadId}`);
  }

  const terminal = all
    .filter((w: WatchJob) => w.status !== 'active')
    .sort((a: WatchJob, b: WatchJob) => Date.parse(b.terminalAt ?? '') - Date.parse(a.terminalAt ?? ''))
    .slice(0, 10);
  if (terminal.length > 0) {
    console.log('Recent terminal (last 10):');
    for (const w of terminal) {
      console.log(`${w.id}  ${w.status}  ${w.terminalAt ?? 'unknown'}  ${w.description}`);
    }
  }

  return 0;
}

async function rmSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, new Set());
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const id = parsed.positionals[0];
  if (!id) {
    console.error(USAGE);
    return 2;
  }

  const result = await cancelWatchJob(id);
  if (result.ok) {
    console.log(`Cancelled watch ${id}.`);
    return 0;
  }
  console.error(`Error: ${result.error}`);
  return 3;
}

/**
 * `pa watch re-register <id>` (WP-D2 B.7, 2026-09-02) — copies a TERMINAL row's
 * spec (description/check/deadline-span/interval/topic) into a FRESH active watch
 * via the existing add path, so all validation and the cap still apply and the old
 * row stays for audit until TERMINAL_RETENTION prunes it. Unknown or still-active
 * ids are refused with exit 3 (the documented store-rejection code); a cancelled
 * watch is refused too — cancelling was an explicit kill, re-register
 * is not a way around it.
 */
async function reRegisterSubcommand(args: string[]): Promise<number> {
  const parsed = parseFlags(args, new Set());
  if (parsed.unknown.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknown.join(', ')}`);
    return 2;
  }

  const id = parsed.positionals[0];
  if (!id) {
    console.error(USAGE);
    return 2;
  }

  const all = await listWatchJobs();
  const row = all.find((w: WatchJob) => w.id === id);
  if (!row) {
    console.error(`Error: unknown watch id ${id} — see \`pa watch list\`.`);
    return 3;
  }
  if (row.status === 'active') {
    console.error(`Error: watch ${id} is still active — nothing to re-register.`);
    return 3;
  }
  if (row.status === 'cancelled') {
    console.error(`Error: watch ${id} was cancelled — re-add it with \`pa watch add\` instead.`);
    return 3;
  }

  const input: WatchInput = {
    description: row.description,
    check: row.check,
    intervalSeconds: row.intervalMs / 1000,
    deadlineMinutes: (Date.parse(row.deadlineAt) - Date.parse(row.createdAt)) / 60_000,
    source: { kind: 'cli', chatId: row.source.chatId, threadId: row.source.threadId, refId: null },
    // A re-registered watch keeps its origin conversation (WP-01), otherwise
    // the re-armed report would fall back to minting a fresh inbox card.
    ...(row.source.originTaskId ? { originTaskId: row.source.originTaskId } : {}),
  };

  const reg = await addWatchJob(input);
  if (reg.ok) {
    console.log(`Watch ${reg.watch.id} re-registered from ${row.id} — reports to chat ${row.source.chatId} thread ${row.source.threadId}, deadline ${reg.watch.deadlineAt}.`);
    return 0;
  }
  console.error(`Error: ${reg.error}`);
  return 3;
}

export async function watchCommand(args: string[], env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): Promise<number> {
  const sub = args[0];
  switch (sub) {
    case 'add':
      return addSubcommand(args.slice(1), env);
    case 'list':
      return listSubcommand(args.slice(1));
    case 'rm':
      return rmSubcommand(args.slice(1));
    case 're-register':
      return reRegisterSubcommand(args.slice(1));
    default:
      console.error(USAGE);
      return 2;
  }
}
