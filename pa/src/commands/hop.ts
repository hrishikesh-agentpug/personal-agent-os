/**
 * `pa hop` — wrapper that spawns a child CLI, records a hop ledger row,
 * and optionally enforces a git-stash guard and dispatch-window observations.
 *
 * Usage:
 *   pa hop --from <ctx> [--model <id>] [--timeout <secs>] [--guard git-stash] [--dispatch <id>] [--log <path>] -- <cmd> [args...]
 *   pa hop log [--tail N]
 */
import { runHop, hopLogCommand, type HopOptions } from '../lib/cli-hop-ledger.js';

const USAGE = `Usage:
  pa hop --from <ctx> [--model <id>] [--timeout <secs>] [--guard git-stash] [--dispatch <id>] [--log <path>] -- <cmd> [args...]
  pa hop log [--tail N]

Wrap a CLI invocation and record a hop ledger row.

Options:
  --from <ctx>       Source context label (e.g., "lane", "skill", "run-tracked")
  --model <id>       Model identifier (optional)
  --timeout <secs>   Kill child after N seconds (exit code 124 on timeout)
  --guard git-stash  Prepend a PATH shim that refuses 'git stash' subcommands
  --dispatch <id>    Write dispatch-window observation rows (start/terminal)
  --log <path>       Caller-declared run-log path recorded in the row (null when omitted)
  --                 Separator: everything after is the command to run
  log                Print recent hop ledger rows
  --tail N           Number of rows to print (default: 20)

Examples:
  pa hop --from lane --model opencode/space-bunny-free -- opencode run --auto -m "model" "prompt"
  pa hop --from skill --guard git-stash --dispatch lane:abc123:brief -- git stash list
  pa hop --from lane --log D:/logs/run-1.log -- opencode run "prompt"
  pa hop log --tail 50
`;

interface ParsedHopArgs {
  subcommand: 'run' | 'log' | 'help';
  from?: string;
  model?: string | null;
  timeoutSecs?: number;
  guard?: 'git-stash' | null;
  dispatchId?: string | null;
  logPath?: string | null;
  command?: string;
  commandArgs: string[];
  tail?: number;
  help: boolean;
  unknownFlags?: string[];
}

function parseHopArgs(args: string[]): ParsedHopArgs {
  const parsed: ParsedHopArgs = {
    subcommand: 'run',
    commandArgs: [],
    help: false,
  };

  // No args = show help
  if (args.length === 0) {
    parsed.help = true;
    return parsed;
  }

  let doubleDashSeen = false;
  let i = 0;

  if (args[0] === 'log') {
    parsed.subcommand = 'log';
    i = 1;
  } else if (args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    parsed.subcommand = 'help';
  }

  while (i < args.length) {
    const arg = args[i];

    if (!doubleDashSeen && (arg === '--help' || arg === '-h')) {
      parsed.help = true;
      i++;
      continue;
    }

    if (!doubleDashSeen && arg === '--from') {
      parsed.from = args[++i];
      i++;
      continue;
    }

    if (!doubleDashSeen && arg === '--model') {
      parsed.model = args[++i];
      i++;
      continue;
    }

    if (!doubleDashSeen && arg === '--timeout') {
      parsed.timeoutSecs = parseInt(args[++i], 10);
      i++;
      continue;
    }

    if (!doubleDashSeen && arg === '--guard') {
      const val = args[++i];
      if (val === 'git-stash') {
        parsed.guard = 'git-stash';
      }
      i++;
      continue;
    }

    if (!doubleDashSeen && arg === '--dispatch') {
      parsed.dispatchId = args[++i];
      i++;
      continue;
    }

    if (!doubleDashSeen && arg === '--log') {
      parsed.logPath = args[++i];
      i++;
      continue;
    }

    if (!doubleDashSeen && arg === '--tail') {
      parsed.tail = parseInt(args[++i], 10);
      i++;
      continue;
    }

    if (!doubleDashSeen && arg === '--') {
      doubleDashSeen = true;
      i++;
      continue;
    }

    if (!doubleDashSeen && arg.startsWith('--')) {
      // Unknown flag before --
      parsed.unknownFlags = parsed.unknownFlags ?? [];
      parsed.unknownFlags.push(arg);
      i++;
      continue;
    }

    if (doubleDashSeen) {
      parsed.commandArgs.push(arg);
      i++;
      continue;
    }

    // Before --, positional args (shouldn't happen in normal usage, but handle gracefully)
    parsed.commandArgs.push(arg);
    i++;
  }

  // The command is the first element of commandArgs, rest are its args
  if (parsed.commandArgs.length > 0) {
    parsed.command = parsed.commandArgs[0];
    parsed.commandArgs = parsed.commandArgs.slice(1);
  }

  return parsed;
}

export async function hopCommand(args: string[]): Promise<number> {
  const parsed = parseHopArgs(args);

  if (parsed.subcommand === 'help' || parsed.help) {
    console.log(USAGE);
    return 0;
  }

  if (parsed.unknownFlags && parsed.unknownFlags.length > 0) {
    console.error(USAGE);
    console.error(`Unrecognized option(s): ${parsed.unknownFlags.join(', ')}`);
    return 2;
  }

  if (parsed.subcommand === 'log') {
    return hopLogCommand(['--tail', String(parsed.tail ?? 20)]);
  }

  if (!parsed.from) {
    console.error(USAGE);
    console.error('Error: --from is required.');
    return 2;
  }

  if (!parsed.command) {
    console.error(USAGE);
    console.error('Error: no command specified after `--`.');
    return 2;
  }

  const opts: HopOptions = {
    from: parsed.from,
    model: parsed.model ?? null,
    timeoutSecs: parsed.timeoutSecs,
    guard: parsed.guard ?? null,
    dispatchId: parsed.dispatchId ?? null,
    logPath: parsed.logPath ?? null,
    command: parsed.command,
    args: parsed.commandArgs,
  };

  const result = await runHop(opts);
  return result.exitCode;
}