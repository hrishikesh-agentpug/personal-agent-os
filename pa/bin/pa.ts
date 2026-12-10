#!/usr/bin/env node

import { runCommand, exitCodeForCommandResult } from '../src/commands/run.js';
// Separate line on purpose: run-exit-code.test.ts T6 pins the exact import string above.
import { parseRunCliArgs } from '../src/commands/run.js';
import { spawnSync } from 'node:child_process';
import { bindSqliteDriver, describeSqliteAbiMismatch, installNodeCandidate, probeSqliteLoad } from '../src/lib/sqlite-driver.js';
import { listCommand } from '../src/commands/list.js';
import { workersCommand } from '../src/commands/workers-cmd.js';
import { logsCommand } from '../src/commands/logs.js';
import { catchupCommand } from '../src/commands/catchup.js';
import { schedulesSyncCommand, schedulesListCommand } from '../src/commands/schedules.js';
import { initCommand } from '../src/commands/init.js';
import { purgeLocksCommand } from '../src/commands/purge-locks.js';
import { learnCommand } from '../src/commands/learn.js';
import { draftsCommand } from '../src/commands/drafts-cmd.js';
import { approveCommand } from '../src/commands/approve.js';
import { rejectCommand } from '../src/commands/reject.js';
import { healthCommand } from '../src/commands/health.js';
import { notifyCommand } from '../src/commands/notify-cmd.js';
import { pingCommand } from '../src/commands/ping-cmd.js';
import { bgtasksCommand } from '../src/commands/bgtasks.js';
import { refCommand } from '../src/commands/ref.js';
import { recallCommand } from '../src/commands/recall.js';
import { improvementsCommand, acceptRollbackCommand, decideCommand } from '../src/commands/improvements.js';
import { costsCommand } from '../src/commands/costs.js';
import { maintenanceCommand } from '../src/commands/maintenance.js';
import { publicSyncCommand } from '../src/commands/public-sync.js';
import { claimCommand, releaseCommand, claimsCommand } from '../src/commands/claim.js';
import { admitCommand } from '../src/commands/admit.js';
import { reconcileCommand } from '../src/commands/reconcile.js';
import { chainRunCommand, chainListCommand } from '../src/commands/chain.js';
import { sloReportCommand } from '../src/commands/slo.js';
import { rulesCommand } from '../src/commands/rules.js';
import { fixCommand } from '../src/commands/fix.js';
import { gitGuardCommand } from '../src/commands/git-guard.js';
import { flowCommand } from '../src/commands/flow.js';
import { statusCommand } from '../src/commands/status.js';
import { watchCommand } from '../src/commands/watch.js';
import { topicTaskCommand, topicNoteCommand, topicEventsCommand } from '../src/commands/topic.js';
import { conversationCommand } from '../src/commands/conversation.js';
import { orphanCommand } from '../src/commands/orphan.js';
import { brainSweepCommand } from '../src/commands/brain-sweep.js';
import { docsLintCommand } from '../src/commands/docs-lint.js';
import { knowledgeCommand } from '../src/commands/knowledge.js';
import { backlogCommand } from '../src/commands/backlog.js';
import { authCommand } from '../src/commands/auth.js';
import { doctorCommand } from '../src/commands/doctor.js';
import { coexistenceCommand } from '../src/commands/coexistence.js';
import { verifyInstallCommand } from '../src/commands/verify-install.js';
import { updateCommand } from '../src/commands/update.js';
import { integrationCommand } from '../src/commands/integration.js';
import { busCommand } from '../src/commands/bus.js';
import { browserEnsureCommand, browserStopCommand } from '../src/commands/browser.js';
import { typesafeCommand } from '../src/commands/typesafe.js';
import { routeFilingCommand } from '../src/commands/route-filing.js';
import { pairCommand } from '../src/commands/pair.js';
import { svcCommand } from '../src/commands/svc.js';
import { routingPolicyCommand } from '../src/commands/routing-policy-cmd.js';
import { runTrackedCommand } from '../src/commands/run-tracked.js';
import { hopCommand } from '../src/commands/hop.js';
import { runModelCapCommand } from '../src/commands/model-cap.js';
import { runCliCommand } from '../src/commands/cli-add.js';
import { profileCommand } from '../src/commands/profile.js';
import { enforceMemberCliGate } from '../src/lib/member-cli-gate.js';

async function mcpServeCommand(): Promise<void> {
  // @ts-ignore - .mjs module without declaration file
  await import('../mcp/server.mjs');
  // Server is now running on stdio
}

async function mcpManifestCommand(): Promise<void> {
  const { repoRootFromModule } = await import('../src/lib/git-root.js');
  const repoRoot = await repoRootFromModule(__filename);
  const mcpServerPath = repoRoot.replace(/\\/g, '/') + '/pa/mcp/server.mjs';

  const manifest = {
    name: 'pa-cli-mcp-server',
    version: '1.0.0',
    description: 'Personal Assistant CLI MCP server — read-only tools for pa lookup and coordination',
    tools: [
      {
        name: 'pa_ref_lookup',
        description: 'Look up a pa ref-ID (e.g. "c-a59a") to find what message produced it. Returns the full record with timestamp, worker, chat context, and text preview.',
      },
      {
        name: 'pa_claims',
        description: 'List active path reservations and recently modified files (last 15 minutes). Used for multi-session coordination.',
      },
      {
        name: 'pa_maintenance_status',
        description: 'Show the maintenance ledger — last run time, outcome, consecutive failures/skips for each declared maintenance job.',
      },
      {
        name: 'pa_costs',
        description: 'Show usage/cost rollup by worker, model, and skill. Supports time periods (week/month) and optional skill filtering.',
      },
      {
        name: 'pa_slo_report',
        description: 'Generate SLO error budget report. Shows service-level objectives, error budget consumed/remaining, and event breakdowns.',
      },
      {
        name: 'pa_recall',
        description: 'Full-text search across archived conversation turns, worker run traces, per-topic brains, the Ecosystem KB and judgment-call decision rows. Use before assuming something was never discussed.',
      },
    ],
    transport: 'stdio',
    command: 'pa mcp serve',
  };

  console.log('# pa MCP Server Manifest\n');
  console.log('Save this manifest to ~/.pa/mcp.json for manual registration:\n');
  console.log('```json');
  console.log(JSON.stringify(manifest, null, 2));
  console.log('```\n');
  console.log('## Registration Instructions\n');
  console.log('### Claude (claude mcp add)\n');
  console.log('```bash');
  console.log('claude mcp add pa-mcp -- pa mcp serve');
  console.log('```\n');
  console.log("`--` separates the server name from the launch command. Stdio is the default transport, so no transport flag is needed (use `--transport http` only for URL servers). The `-s` scope flag chooses where the entry lands: `local` (default) writes `~/.claude.json` under the current project's entry, `user` makes it available in every project, and `project` writes a `.mcp.json` at the project root.\n");
  console.log('### Codex (~/.codex/config.toml — TOML, one [mcp_servers.<name>] table per server)\n');
  console.log('```toml');
  console.log('[mcp_servers.pa-mcp]');
  console.log('command = "node"');
  console.log(`args = ["${mcpServerPath}"]`);
  console.log('```\n');
  console.log('Optional `[mcp_servers.<name>.env]` and `[mcp_servers.<name>.tools.<tool>]` (e.g. an `approval_mode` override) tables sit alongside. There is no `~/.codex/config.json` — Codex reads only the TOML file.\n');
  console.log('### agy (~/.gemini/settings.json — top-level mcpServers object)\n');
  console.log('```json');
  console.log('{');
  console.log('  "mcpServers": {');
  console.log('    "pa-mcp": {');
  console.log('      "command": "node",');
  console.log(`      "args": ["${mcpServerPath}"]`);
  console.log('    }');
  console.log('  }');
  console.log('}');
  console.log('```\n');
  console.log('Entries use the same `{command, args, env, cwd}` stdio shape as Claude (plus `timeout` and `trust`). There is no `~/.agy/config.yaml` — agy\'s MCP servers are configured in `~/.gemini/settings.json` (a per-project `.gemini/settings.json` works the same way).\n');
}

const USAGE = `
pa — Personal Assistant CLI Dispatcher

Usage:
  pa init                       Initialize ~/.pa/ directory and config
  pa run <skill> [--worker <name>] [--session <label>] [-- <args>]  Run a skill with automatic worker failover
  pa list                       List all skills with schedules and last run
  pa workers                  Show available AI CLI workers
  pa logs <skill> [--last N]  View execution logs for a skill
  pa catchup [--topic t]      Run missed scheduled skills once, by topic partition
  pa catchup --loop           Run the long-lived scheduler loop (skills + maintenance lanes)
  pa purge-locks                Clear stale resource locks from blackboard
  pa schedules sync           Register schedules with OS task scheduler
  pa schedules list           Show registered scheduled tasks
  pa learn [--days N]         Analyze conversations & failures, propose skill drafts
  pa drafts [--pending|--rejected|--approved]  List skill drafts
  pa approve <name> [--edit]  Approve a draft and install as active skill
  pa reject <name>            Reject a skill draft
  pa fix <family> [--note "..."]  Record a shipped fix in the fix ledger (stops the family re-alerting)
  pa fix --list                 List fix-ledger records (oldest first);
  pa watch add --desc "<text>" --type <file_exists|file_gone|file_newer_than|file_contains|process_gone> [--path <p>|--pattern <re>|--pid <n>|--since <iso>] [--deadline <dur>] [--interval <dur>] [--chat-id <id>] [--thread-id <n>] [--origin-task <vi-id>]
  pa watch list [--json]      List registered async watches (active + last 10 terminal)
  pa watch rm <id>            Cancel a watch (no Telegram report is sent)
  pa watch re-register <id>   Re-arm a terminal watch (copy spec into a fresh active row)
  pa auth request --shape S1|S2|S3|S4|S5 --provider <name> [--prompt <text>] [--task <vi-id>] [--tenant <t-id>] [--expires <seconds>] [--confirmable] [--json]
  pa auth wait <request-id> [--timeout <seconds>] [--json]  Poll until answered, expired, or timed out
  pa auth answer --request <request-id> [--tenant <t-id>]  Deliver a value from stdin (app/interactive shells only)
  pa auth learn --provider <name> --shape S1..S5 --command <text>  Record a provider profile in ~/.pa/auth-profiles.yaml
  pa admit --class operator|background [--json]              Check global memory admission status
  pa topic-task add <chatId>_<threadId> --title "<t>" --prompt "<p>" [--origin-task <vi-id> | --new-conversation]  Start a follow-up turn (from inside a voice task it continues that conversation; --origin-task names it explicitly, --new-conversation opens a separate card)
  pa topic-task list <topicKey>  List a topic's queued + in-flight (running/parked) tasks
  pa topic-note add <topicKey> "<text>" [--key <k>] [--expires YYYY-MM-DD]  Add an OPEN note to the topic store (rendered into the prompt's Open items)
  pa topic-note list <topicKey>  List the topic's notes from the store
  pa topic-note close <topicKey> <key>  Close an OPEN note (DONE)
  pa topic-events <topicKey>  Show the topic's event log (newest last, last 20)
  pa conversation mint --name "<n>" [--channel telegram|pwa] [--description "<d>"] [--chat-id <id>]
  pa pair [--ttl <min>]         Mint a one-time voice-inbox pairing code (needs PA_OPERATOR_USER_ID)
  pa profile <list|create|adopt|sync-allowlist|export-allowlist>  Manage machine profiles (per-home installs)
  pa svc status [name] | pa svc start|stop|restart <name>
                              Service verbs for the control plane (services: voice-inbox, relay, catchup)
  pa flow config --json       Print the resolved git_workflow ref map and flow block as one JSON object
  pa git-guard [<dir>] [--session <label>] [--path <p> ... | -- <path>...]
                             Check whether skills may run git on your behalf; also refuses when a commit
                             target (staged index, or named paths) sits under a foreign ACTIVE claim (exit 0 = yes, 1 = no)
  pa health                   Show system health status
  pa doctor [--json|--text]   Detect machine profile: os/shell/cpu/mem/disk/scheduler/workers (read-only; JSON default, --text table)
  pa coexistence list|restore List/restore pa's registered, reversible edits to existing CLI configs (registry-and-restore)
  pa verify-install [--json] [--skill <name>] Run the install acceptance probes; JSON emits the pinned verdict schema
  pa update [--dry-run]              Fetch framework updates, merge (aborting on conflict), rebuild, verify the install
  pa integration list [--json]            Integration catalog with install state — check it before building a capability
  pa integration show <name> [--skill]    Entry details; --skill prints the installed skill's instructions
  pa integration add <name> [--no-adapt]  Clone the pinned package, adapt it to this machine, health-check it, install its skill
  pa integration update <name>|--all [--adapt]  Move to the catalog's pinned commit (keeps adapter/ and data/)
  pa integration check [<name>]           Run integration health checks (exit 1 if any is unhealthy)
  pa integration remove <name> [--force]  Uninstall; your data is kept for a later re-add
  pa integration sync                     Refresh the pa-<name> skill stubs in ~/.claude/skills
  pa status                   One-screen overview: health, git, skills/next-due, claims, DLQ, maintenance
  pa notify --subject <s> (--body <b> | --body-file <path> | --body-stdin) [--dedup-key <k>] [--topic-thread <id>] [--severity info|warn|error]
  pa ping --title <t> [--body <b>] | --payload-file <path.json> [--cleanup] [--no-toast] [--no-ping]
  pa bgtasks [--json] [--kill <pid>]  List or kill background descendant processes
  pa browser ensure [--headed|--headless] [--port N]   Launch/attach PA's CDP Chrome (prints the handle as JSON)
  pa browser stop               Kill the pidfile-recorded browser-session Chrome
  pa ref <refId>              Look up what message produced a Ref ID (e.g. 'pa ref c-a59a')
  pa recall "<q>" [--thread N] [--json]   Full-text search over turns, traces, brains, KB
  pa improvements [--since N] Eval self-improver's applied/rolled-back changes (default 30d)
  pa improvements accept <commit_hash> [--reason "..."]  Record a human decision to KEEP a commit whose rollback failed
  pa maintenance list         List declared maintenance jobs + resolved target paths
  pa brain-sweep [--skill-held-lock]  Deterministic update-brain snapshot: commit managed brain paths per owner, defer+alert the rest (never --allow-empty)
  pa docs-lint [--] [path ...]      Budgeted-doc gate (AI-242): size budgets + 24h same-file-trim counter; scoped to named paths or all budgeted docs (exit 0 clean, 1 = landing fails)
  pa knowledge ask|apply|status --manifest <path>   Operator-approved shared notes and member-note moves
  pa backlog add --section <bugs|features|process> --title "<t>" (--body "<text>" | --body-file <path>) --session <label>
  pa backlog status --target <AI-nnn> --status-line "<full replacement paragraph>" --session <label>
  pa backlog pending [--json]    List unmerged fragments (dedup check before filing)
  pa backlog archive [--dry-run]    Move DONE-class items out of backlog/open-*.md into backlog/completed-<date>.md
  pa backlog migrate    One-time cutover: BACKLOG.md → router + backlog/open-*.md section files
  pa orphan <list|land|keep|diff> [gid]  Orphaned-edit store + operator-gated disposition (land re-checks reservations/lock at press time)
  pa maintenance status       Show the maintenance ledger (last run, outcome, skips)
  pa maintenance run <job> [--dry-run]  Run one job now; --dry-run touches nothing
  pa public-sync [--public-dir <path>] [--dry-run]  Sync the derived pa-public mirror (nested at <repo root>/pa-public) from private HEAD
  pa claim <path...> --session <label> --note "<text>" [--ttl <minutes>] [--force] [--wait <seconds>]
                               Reserve path(s)/@logical-resource for multi-session coordination
  pa claim --renew <id> [--ttl <minutes>]  Extend an existing reservation
  pa release <id> [--session <label>] [--force]  Release a reservation by id (ownership-checked when --session is given)
  pa claims [--stats [--days N] [--json]]  Show active reservations + recently modified paths, or a reservation-activity rollup
  pa reconcile [--check [--range <ref>] [--max-commits <n>]] [--restore <path>] [--merge <path>]  Detect/restore/diagnose reverted files (live tree or pushed range)
  pa costs [--day|--week|--month] [--skill <name>] [--json]  Show usage/cost rollup by worker, model, and skill
  pa slo report [--month <YYYY-MM>] [--json]  Generate SLO error budget report
  pa rules list [--active] | show <id> | supersede <id> --reason "…" | accept <id> | weekly [--json]  Feedback-rules store (AI-165)
  pa mcp serve                Start the MCP stdio server (for Claude/Codex/agy integration)
  pa mcp manifest             Print MCP manifest + registration instructions
  pa bus send <to> --from <addr> --body <text> [--reply-to <id>]  Send a bus message (content-hash dedup)
  pa bus inbox <address> [--peek]    Pop (or peek) the next message; touches cursor
  pa bus list <address>              List queued envelopes for an address (no consume)
  pa bus wait <address> [--timeout <s>]  Wait for a new envelope (default 60s)
  pa bus register <address> --capabilities <csv>  Register an address
  pa bus registry                    List registered addresses + capabilities
  pa bus whoami [--provider <name>] [--repo <name>]  Print the derived provider@repo address
  pa typesafe check [--samples N]  Send N trivial TypeSafe questions; print latency and token usage (needs TYPESAFE_API_KEY)
  pa typesafe eval --judge [--since D] [--until D] [--limit N] [--agy N] [--labels-only] [--dry-run] [--out <path>]  Score the code/general turn judge against Claude-labelled past requests
  pa routing-policy <show|status|append|replace|compile|check|keep|undo|apply|discard|recompile|mute>  plain-language routing policy
  pa route-filing --payload-file <path> [--dry-run] [--no-judge]  Ask the routing brain where a skill deliverable with no home belongs (prints one JSON line)
  pa chain run <name>         Execute a sequential workflow chain
  pa chain list               List available chains
  pa hop --from <ctx> [--model <id>] [--timeout <secs>] [--guard git-stash] [--dispatch <id>] -- <cmd> [args...]
                              Wrap a CLI invocation and record a hop ledger row (tokens, timing, rate-limit).
  pa hop log [--tail N]       Print recent hop ledger rows.
  pa model-cap --cap <tag> | --penalize <tag> [--reset <s>] | --success <tag> | --take <tag> | --release <dir> | --list | --set <tag> <cap>
                              Per-model concurrency governor (caps, slots, learning).
  pa cli add <name> [--answers <file>] [--probe-only]
                              Onboard a new CLI: manifest -> workers block, router rows, sync wrapper, hooks.
  pa cli remove <name>        Reverse pa cli add (config splice, hooks, manifest, wrapper).
  pa help                     Show this help message
`.trim();

// --- node-abi-gate (2026-11-24) ----------------------------------------------
//
// pa's native modules (better-sqlite3) are built for the install's own node.
// The addon dlopens LAZILY at the first open — `require` alone never touches
// the ABI — so a `pa` run under a different first-on-PATH Node used to
// explode inside the voice-inbox-ledger readers and FAIL OPEN: reads and
// appends silently skipped ledger data (exit 0 / a lying "not found").
// Before any dispatch, force the real load: on an ABI mismatch re-exec under
// the node beside this launcher (ABI-verified), else refuse with exit 1
// naming both node paths. The env guard keeps the re-exec'd child looping.

const SQLITE_REEXEC_GUARD = 'PA_SQLITE_REEXEC';

/** Exit codes for a re-exec'd child killed by a signal (128+n convention). */
const CHILD_SIGNAL_EXIT: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };

/** The candidate's ABI via `node -p process.versions.modules`; NaN when it
 *  cannot be verified (never re-exec toward an unverified ABI). */
function candidateNodeAbi(candidate: string): number {
  const r = spawnSync(candidate, ['-p', 'process.versions.modules'], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return NaN;
  const n = Number.parseInt((r.stdout ?? '').trim(), 10);
  return Number.isFinite(n) ? n : NaN;
}

function sqliteAbiGate(): void {
  // Consume-and-clear the loop guard: it names THIS process a re-exec'd
  // child and must never leak past it. pa spreads process.env into every
  // worker/skill/hook grandchild, and those grandchildren invoke bare `pa`
  // via PATH — a grandchild under the wrong node must stay free to heal
  // (re-exec) on its own (deep-recheck fix, 2026-11-24).
  const guarded = process.env[SQLITE_REEXEC_GUARD] !== undefined;
  if (guarded) delete process.env[SQLITE_REEXEC_GUARD];
  const probe = probeSqliteLoad();
  if (probe.ok) return;
  const mismatch = describeSqliteAbiMismatch(probe.error);
  if (!mismatch) {
    // Non-ABI load failures keep today's behavior (warn + continue); the
    // driver prints its own loud block on the open path when it can
    // classify one.
    process.stderr.write(`pa: better-sqlite3 failed to load (${probe.error instanceof Error ? probe.error.message : String(probe.error)}); continuing.\n`);
    return;
  }
  const candidate = installNodeCandidate();
  const candidateAbi = candidate ? candidateNodeAbi(candidate) : NaN;
  if (candidate && Number.isFinite(candidateAbi) && candidateAbi === mismatch.builtFor && !guarded) {
    const child = spawnSync(candidate, [process.argv[1] as string, ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: { ...process.env, [SQLITE_REEXEC_GUARD]: '1' },
      windowsHide: true,
    });
    if (child.status !== null) process.exit(child.status);
    // Killed by a signal: report 128+n, not a flattened generic failure.
    if (child.signal !== null && CHILD_SIGNAL_EXIT[child.signal] !== undefined) {
      process.exit(128 + CHILD_SIGNAL_EXIT[child.signal]);
    }
    // Spawn failure (EACCES/ENOENT race after the ABI probe) or a death by an
    // unmapped signal: still LOUD — a silent exit 1 is the exact failure
    // class this gate exists to eliminate (wp1 verify, 2026-11-24).
    process.stderr.write(
      child.error
        ? `pa: refusing to run — could not re-exec the verified node (${candidate}): ${child.error.message}\n`
        : `pa: the re-exec'd pa child died by signal ${child.signal ?? 'unknown'}.\n`,
    );
    process.exit(1);
  }
  // Re-exec impossible (or already tried once): refuse loudly rather than
  // letting the ledger readers fail open on silent empty reads.
  process.stderr.write(
    [
      `pa: refusing to run — better-sqlite3 was built for NODE_MODULE_VERSION ${mismatch.builtFor}, but the current Node requires ${mismatch.currentRequires}.`,
      `  current node:  ${process.execPath}`,
      `  expected node: ${candidate ?? '(no sibling node beside the pa launcher)'}${Number.isFinite(candidateAbi) ? ` (ABI ${candidateAbi})` : ''}`,
      "  Run pa via its install launcher (the launcher's own node), or rebuild better-sqlite3 for this Node.",
      '',
    ].join('\n'),
  );
  process.exit(1);
}

async function main(): Promise<void> {
  try {
    bindSqliteDriver();
  } catch (err) {
    process.stderr.write(`pa: sqlite driver not bound, continuing with pa's own copy: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  const args = process.argv.slice(2);
  // Member accounts: deny-by-default for every subcommand (before any dispatch or store read).
  enforceMemberCliGate(args);
  // node-abi-gate: never dispatch under a Node the native modules reject —
  // see the block comment above sqliteAbiGate.
  sqliteAbiGate();
  const command = args[0];

  try {
    switch (command) {
      case 'init':
        await initCommand();
        break;

      case 'run': {
        // Backlog P2 (2026-10-16): the skill name is the first POSITIONAL token —
        // `pa run --worker claude commit -- <paths>` used to read args[1]='--worker'
        // as the skill and die with "Skill '--worker' not found".
        const parsed = parseRunCliArgs(args);
        const { skillName, preferredWorker, promptArgs, sessionLabel, extraArgs, usageError } = parsed;
        if (usageError) {
          console.error(`Usage: pa run <skill> [--prompt-args "<text>"] [--worker <name>] [--session <label>] [-- <extra-args>]\nError: ${usageError}`);
          process.exitCode = 2;
          break;
        }
        // AI-255 B1: PA_SESSION is the claims-gate identity `pa git-guard`
        // reads — the worker env spreads process.env, so pinning it here
        // reaches the skill's git-guard children AND trigger-child `pa run`s
        // for free. Fallback: a session that only ever registered a bus
        // address (the hooks' env) still gets an exemptable identity.
        if (sessionLabel) process.env.PA_SESSION = sessionLabel;
        if (!process.env.PA_SESSION && process.env.PA_BUS_ADDRESS) {
          process.env.PA_SESSION = process.env.PA_BUS_ADDRESS;
        }
        // AI-179 WP-2: this CommandResult used to be discarded, so every `pa run`
        // exited 0 and a failed push read as success. Map it to the exit code —
        // chains.ts's spawnPa keys success on this code, so chain `on_failure` now
        // fires on real skill failures. The bot's spawns stay fire-and-forget BY
        // DESIGN and must NOT start consuming it (no failover on a lock-lost abort).
        const result = await runCommand(skillName ?? '', extraArgs, 0, preferredWorker, promptArgs);
        process.exitCode = exitCodeForCommandResult(result);
        break;
      }

      case 'list':
      case 'ls':
        await listCommand();
        break;

      case 'workers': {
        // Extract subcommand args (e.g., 'pin <name>')
        const subArgs = args.slice(1);
        await workersCommand(subArgs);
        break;
      }

      case 'logs': {
        const skillName = args[1];
        const lastIdx = args.indexOf('--last');
        const count = lastIdx !== -1 ? parseInt(args[lastIdx + 1], 10) || 10 : 10;
        const full = args.includes('--full');
        await logsCommand(skillName, count, full);
        break;
      }

      case 'catchup': {
        const topicIdx = args.indexOf('--topic') !== -1 ? args.indexOf('--topic') : args.indexOf('-t');
        const topic = topicIdx !== -1 ? args[topicIdx + 1] : undefined;
        const loop = args.includes('--loop');
        if (loop && topicIdx !== -1) {
          console.log('pa catchup --loop does not take --topic (the loop serves all its lanes).');
          process.exitCode = 2;
          break;
        }
        await catchupCommand({ topic, loop });
        break;
      }

      case 'purge-locks':
        await purgeLocksCommand();
        break;

      case 'schedules': {
        const sub = args[1];
        if (sub === 'sync') {
          await schedulesSyncCommand();
        } else if (sub === 'list') {
          await schedulesListCommand();
        } else {
          console.log('Usage: pa schedules <sync|list>');
        }
        break;
      }

      case 'learn': {
        const daysIdx = args.indexOf('--days');
        const days = daysIdx !== -1 ? parseInt(args[daysIdx + 1], 10) || 14 : 14;
        const conversationsOnly = args.includes('--conversations-only');
        const failuresOnly = args.includes('--failures-only');
        await learnCommand(days, { conversationsOnly, failuresOnly });
        break;
      }

      case 'drafts': {
        const filter = args.includes('--rejected') ? 'rejected'
          : args.includes('--approved') ? 'approved'
          : 'pending';
        await draftsCommand(filter);
        break;
      }

      case 'approve':
        await approveCommand(args[1], args.includes('--edit'));
        break;

      case 'reject':
        await rejectCommand(args[1]);
        break;

      case 'fix':
        await fixCommand(args.slice(1));
        break;

      case 'flow':
        process.exitCode = await flowCommand(args.slice(1));
        break;

      case 'git-guard':
        process.exitCode = await gitGuardCommand(args.slice(1));
        break;

      case 'watch':
        process.exitCode = await watchCommand(args.slice(1));
        break;

      case 'auth':
        process.exitCode = await authCommand(args.slice(1));
        break;

      case 'admit': {
        await admitCommand(args.slice(1));
        break;
      }

      case 'topic-task':
        process.exitCode = await topicTaskCommand(args.slice(1));
        break;

      case 'topic-note':
        process.exitCode = await topicNoteCommand(args.slice(1));
        break;

      case 'topic-events':
        process.exitCode = await topicEventsCommand(args.slice(1));
        break;

      case 'conversation':
        await conversationCommand(args.slice(1));
        break;

      case 'pair':
        process.exitCode = pairCommand(args.slice(1));
        break;

      case 'profile':
        process.exitCode = await profileCommand(args.slice(1));
        break;

      case 'svc':
        process.exitCode = await svcCommand(args.slice(1));
        break;

      case 'doctor':
        await doctorCommand(args.slice(1));
        break;

      case 'coexistence':
        await coexistenceCommand(args.slice(1));
        break;

      case 'integration':
        process.exitCode = await integrationCommand(args.slice(1));
        break;

      case 'verify-install':
        await verifyInstallCommand(args.slice(1));
        break;

      case 'update':
        process.exitCode = await updateCommand(args.slice(1));
        break;

      case 'health':
        await healthCommand(args.slice(1));
        break;

      case 'status':
        await statusCommand();
        break;

      case 'notify':
        await notifyCommand(args.slice(1));
        break;

      case 'ping':
        await pingCommand(args.slice(1));
        break;

      case 'orphan':
        await orphanCommand(args.slice(1));
        break;

      case 'brain-sweep':
        await brainSweepCommand(args.slice(1));
        break;

      case 'docs-lint':
        process.exitCode = await docsLintCommand(args.slice(1));
        break;

      case 'knowledge':
        process.exitCode = await knowledgeCommand(args.slice(1));
        break;

      case 'backlog':
        await backlogCommand(args.slice(1));
        break;

      case 'bgtasks':
        await bgtasksCommand(args.slice(1));
        break;

      case 'browser': {
        const sub = args[1];
        if (sub === 'ensure') {
          await browserEnsureCommand(args.slice(2));
        } else if (sub === 'stop') {
          await browserStopCommand();
        } else {
          console.log('Usage: pa browser <ensure [--headed|--headless] [--port N]|stop>');
        }
        break;
      }

      case 'ref':
        await refCommand(args[1]);
        break;

      case 'improvements': {
        if (args[1] === 'accept') {
          const commitHash = args[2];
          const reasonIdx = args.indexOf('--reason');
          const reason = reasonIdx !== -1 ? args[reasonIdx + 1] : undefined;
          await acceptRollbackCommand(commitHash, reason);
        } else if (args[1] === 'decide') {
          process.exitCode = await decideCommand(args.slice(2));
        } else {
          const sinceIdx = args.indexOf('--since');
          const sinceDays = sinceIdx !== -1 ? parseInt(args[sinceIdx + 1], 10) || 30 : 30;
          await improvementsCommand(sinceDays);
        }
        break;
      }

      case 'maintenance':
        await maintenanceCommand(args.slice(1));
        break;

      case 'public-sync':
        process.exitCode = await publicSyncCommand(args.slice(1));
        break;

      case 'claim':
        process.exitCode = await claimCommand(args.slice(1));
        break;

      case 'release':
        process.exitCode = await releaseCommand(args.slice(1));
        break;

      case 'claims':
        process.exitCode = await claimsCommand(args.slice(1));
        break;

      case 'recall':
        process.exitCode = await recallCommand(args.slice(1));
        break;

      case 'reconcile':
        await reconcileCommand(args.slice(1));
        break;

      case 'costs':
        await costsCommand(args.slice(1));
        break;

      case 'chain': {
        const sub = args[1];
        if (sub === 'run') {
          process.exitCode = await chainRunCommand(args.slice(2));
        } else if (sub === 'list') {
          process.exitCode = await chainListCommand();
        } else {
          console.log('Usage: pa chain <run|list>');
        }
        break;
      }

      case 'slo': {
        const sub = args[1];
        if (sub === 'report') {
          await sloReportCommand(args.slice(2));
        } else {
          console.log('Usage: pa slo report [--month <YYYY-MM>] [--json]');
        }
        break;
      }

      case 'rules':
        process.exitCode = await rulesCommand(args.slice(1));
        break;

      case 'mcp': {
        const sub = args[1];
        if (sub === 'serve') {
          await mcpServeCommand();
        } else if (sub === 'manifest') {
          await mcpManifestCommand();
        } else {
          console.log('Usage: pa mcp <serve|manifest>');
        }
        break;
      }

      case 'bus':
        process.exitCode = await busCommand(args.slice(1));
        break;

      case 'routing-policy':
        process.exitCode = await routingPolicyCommand(args.slice(1));
        break;

      case 'typesafe':
        process.exitCode = await typesafeCommand(args.slice(1));
        break;

      case 'route-filing':
        process.exitCode = await routeFilingCommand(args.slice(1));
        break;

      case 'run-tracked':
        process.exitCode = await runTrackedCommand(args.slice(1));
        break;

      case 'hop':
        process.exitCode = await hopCommand(args.slice(1));
        break;

      case 'model-cap':
        await runModelCapCommand(args.slice(1));
        break;

      case 'cli':
        await runCliCommand(args.slice(1));
        break;

      case 'help':
      case '--help':
      case '-h':
      case undefined:
        console.log(USAGE);
        break;

      default:
        throw new Error(`Unknown command: ${command}\nRun 'pa help' for usage.`);
    }
  } catch (err: any) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

main();
