import { mkdir, writeFile, readFile, access } from 'fs/promises';
import { configPath, secretsPath, skillsDir, logsDir, draftsDir, paHome } from '../paths.js';
import type { Discovery, ProvisionIo } from '../lib/provision.js';

/** The `~/.pa/routing-policy.md` scaffold `pa init` writes (SPEC §4.23 Edit 1),
 *  byte-for-byte `examples/routing-policy.example.md` — the public copy of the
 *  same file. COMMENT-ONLY by construction: `normalizePolicyText` (§2.3) reduces
 *  this to the empty string, so a fresh install compiles no policy at all. */
export const DEFAULT_ROUTING_POLICY = `<!--
# My routing policy

Write how you want your assistants chosen, in your own words, below this comment.
Nothing here is used until model_router.policy.enabled is true in config.yaml.
The system turns your words into routing settings, checks the live routing obeys
them, and tells you in the app what it changed (with a one-tap undo).

Examples of what you can say:
- Prefer the fastest assistant for quick questions.
- Try the peak-hour-billed assistant last on weekday mornings.
- Never use <assistant> at weekends.
- Keep a tenth of my weekly allowance for <assistant> in reserve.
-->
`;

export const DEFAULT_CONFIG = `
# Adjust command paths for your system (e.g. absolute paths or .cmd extensions on Windows)
workers:
  - name: claude
    command: claude
    args: ["-p", "--dangerously-skip-permissions", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose"]
    input_mode: stdin-json
    output_format: stream-json
    check: claude --version
    rate_limit_patterns:
      - "rate limit"
      - "token limit"
      - "quota exceeded"
      - "Usage limit"
      - "over your limit"
      - "hit your limit"
    priority: 1
    state_dir: "~/.claude/projects"
    state_pattern: "*.jsonl"
    # secret_allowlist: []  # Uncomment and list secrets this worker may access
    tunables:
      model:
        args: ["--model", "{value}"]
        description: "Model name passed to the CLI (e.g. opusplan, opus, sonnet)."
      effort:
        args: ["--effort", "{value}"]
        values: [low, medium, high, xhigh, max]
        description: "Effort level for the session (Claude Code 2.x --effort)."

  - name: codex
    command: codex
    args: ["exec", "--dangerously-bypass-approvals-and-sandbox", "--color", "never", "--json", "-"]
    input_mode: stdin-text
    output_format: stream-json
    check: codex --version
    check_timeout: 15
    rate_limit_patterns:
      - "hit your usage limit"
      - "rate limit"
      - "quota exceeded"
      - "429"
    # Auth-refusal gate (2026-10-16): error-channel phrases whose match routes a
    # failed dispatch to the auth classifier; a confirmed auth-error AUTO-BENCHES
    # the worker (6h, same rate-limit-state.json store as quota benches) until
    # expiry or a signed-in relogin clears it. Absent/empty = no auth scan.
    auth_patterns:
      - "401"
      - "unauthorized"
      - "missing bearer"
      - "not logged in"
      - "please sign in"
    priority: 2
    state_dir: "~/.codex"
    state_pattern: "state_5.sqlite"
    # codex has no --effort flag; reasoning effort is a -c config override —
    # which is exactly why "args" is a template array and not flag+value.
    # secret_allowlist: []  # Uncomment and list secrets this worker may access
    tunables:
      model:
        args: ["--model", "{value}"]
        description: "Model the agent should use."
      effort:
        args: ["-c", "model_reasoning_effort={value}"]
        values: [minimal, low, medium, high]
        description: "Reasoning effort, via codex's -c config override."

  # opencode free tier — reads your API key from the environment
  # (OPENAI_API_KEY / ANTHROPIC_API_KEY or a provider-specific env var).
  # PA never writes your key into this file.
  # - name: opencode
  #   command: opencode
  #   args: ["run", "{prompt}"]
  #   input_mode: arg
  #   output_format: plain-text
  #   check: opencode --version
  #   priority: 3
  #
  # Optional defense-in-depth: limit which secrets a worker receives.
  # If absent, the worker gets ALL secrets from secrets.env (current behavior).
  # If present, ONLY the named secrets are injected into the worker's environment.
  # Secret names must match pattern [A-Z0-9_]+ (uppercase alphanumeric + underscore).
  # LLM workers (claude, codex, opencode): this field controls which secrets
  #   from secrets.env are injected. Shell skills (cmd:) are unaffected.
  # Example: secret_allowlist: [MY_PROVIDER_API_KEY]
  # secret_allowlist:

bg_tasks:
  alert_seconds: 300
  alert_repeat_seconds: 1800

# === maintenance (optional) ===
# Overrides for declared maintenance jobs. Run \`pa maintenance list\` for the
# full table with resolved target paths. A knob may only DISABLE a job or
# CHANGE its cadence — it can never add or widen a target.
# maintenance:
#   session-gc:    { enabled: true, every: 6h }
#   archive-prune: { every: 1h }

# === usage (optional) ===
# Track token usage and set budget alerts. The \`pa costs\` command reports
# usage rollups by worker, model, and skill. The budget_monthly_usd field is
# parsed but budget alerting is not implemented yet — reserved for future budget alerts.
# Cost estimation requires a price table to be configured — without prices,
# tokens are tracked but costs remain null.
# usage:
#   budget_monthly_usd: 100   # optional monthly USD budget; alerting not implemented yet

# === model_pricing (optional) ===
# Per-million-token USD pricing for cost estimation. Built-in defaults cover
# common models; override here to adjust or add entries. Keys are model names;
# a key matching a worker name prices records that carry no model field.
# model_pricing:
#   gemini-3.7-flash: { input: 0.75, output: 3.75, cache_read: 0.075 }
#   agy: { input: 0.75, output: 3.75, cache_read: 0.075 }

# === quota-aware failover (optional) ===
# Opt-in flag for health-score-based worker ordering. When ON, cooldown
# workers and those with 3+ consecutive failures are demoted to the tail.
# When OFF (default): workers tried in fixed priority order.
# quota_aware_failover: false

# === worker pin (optional) ===
# Persisted override for 'pa worker pin <name>' — set via CLI command.
# worker_pin: "claude"

# === worker constraint rules (optional) ===
# Deterministic worker rules applied to every dispatch (skills, chat turns,
# app lanes) with no model call. demote = try the worker last while the
# window is open; ban = never dispatch to it while the window is open (an
# explicit pin cannot override a ban). Windows are UTC: days 0-6 (0 = Sunday),
# start_hour 0-23 inclusive, end_hour 1-24 exclusive. Without a rules: key, an
# model_router block demotes its zai_workers inside
# cost_tier.peak_window_utc; rules: [] turns every rule off.
# cost_tier:
#   peak_window_utc: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 }
#   rules:
#     - workers: [zclaude]
#       window: { days: [1, 2, 3, 4, 5], start_hour: 6, end_hour: 10 }
#       action: demote

# === routing policy in plain language (optional) ===
# Write how you want assistants chosen in ~/.pa/routing-policy.md. With
# policy.enabled the routing-policy-cycle job turns it into the settings below,
# checks them against the real router, applies them with a one-tap undo, and
# reports each change in the app. scoring ranks candidates by fit, likelihood,
# remaining allowance and your order; quota tells it where allowance is read.
# See docs/routing-policy.md. Merge into your model_router: block.
# model_router:
#   policy:
#     enabled: false
#     auto_apply: true          # false = every change waits for your tap
#     tap_required: [ban, manual_only, priority]
#     undo_retention_days: 7
#   scoring:
#     min_headroom: { default: 0.10 }
# workers:
#   - name: <worker>
#     quota: { source: estimate, plan: [{ window: 7d, limit: 1200, unit: wall_minutes, reset: rolling }] }

# === git workflow (persona switch) ===
# pa ships run-only by default: no skill commits, pushes, or reverts on your
# behalf. Skills probe with: pa git-guard. When enabled, your assistant also
# keeps its own work saved: an end-of-day commit lands once a day when you
# are idle (git_workflow.commit), on the branch this checkout already uses.
# This file ships run-only (enabled: false). \`pa init --provision\` (answer
# yes) opts an own-repo/fork clone in; explicit false always wins over
# auto-detection (C13 — the scaffold never auto-enables).
git_workflow:
  enabled: false
  # commit: end_of_day   # end_of_day | manual | off — the nightly auto-commit
  # report: quiet        # quiet | summary | full

# === bus delivery (optional) ===
# The bus-deliver maintenance job injects queued bus mail into live opencode
# sessions (bus inject capability). Delivery is always on; the only setting
# is opencode.endpoint_pins.
# bus_delivery:
#   opencode:
#     endpoint_pins: []   # e.g. ["http://127.0.0.1:4096"] — loopback URLs only

# === topic taxonomy (fixed; optional) ===
# Standing areas come from the universal seed (pa bot setup-topics) and the
# nightly consolidation sorts the bucket. Absent block = mint_policy fixed:
# runtime callers never mint standing areas; a refused mint files into the
# bucket and records an area_proposed event. See docs/topics-taxonomy.md.
# topics:
#   mint_policy: fixed        # 'fixed' (default) | 'open'
#   hidden_areas: []          # seed_ids forced hidden; "!<seed_id>" forces visible
#   consolidation: {}         # twelve numeric knobs; defaults in docs/topics-taxonomy.md — what the nightly commit reports

# === idle gate (optional) ===
# Skills declaring run_when: idle (and maintenance jobs declaring runWhen: 'idle')
# wait until you are idle, then run; if you never go idle they run anyway once
# their deadline passes. Idle = no chat or app turn, no agent-session activity
# and no keyboard or mouse input for idle_after_minutes. PA_IDLE_GATE=0 in the
# catchup process environment switches the gate off (gated work runs on schedule).
# idle:
#   idle_after_minutes: 30   # quiet this long counts as idle (5-720)
#   deadline_hours: 6        # a gated run waits at most this long after it falls due (up to 24)
#   input_source: auto       # auto = read OS keyboard/mouse idle (Windows only); off = never

# === self-improver systemic detection (optional) ===
# Deterministic failure-family detectors feed a second, id-free alert-census
# source (24h window) into the nightly self-improver report. Report-only by
# default — no family auto-applies a code fix unless listed below. Block
# absent = the defaults shown.
#self_improver:
#  systemic:
#    window_hours: 24             # detector lookback window (1-72)
#    max_catchup_hours: 72        # cap when catching up a missed window (1-168)
#    auto_apply_families: []      # family keys allowed to auto-apply a code fix
#    report_only_paths: []        # extra repo-relative paths forced report-only
#    complaints:
#      file_after_hours: 24       # hours an open complaint cluster stays unfiled
#      lookback_days: 7           # complaint lookback window
#      # baseline_after:          # ISO date; complaints before it are never filed
#    backlog_max_per_night: 5     # cap on backlog fragments filed per night
#    dlq_tail_bytes: 8388608      # DLQ tail read cap for the D5 detector (8 MiB)
#    detector_budget_ms: 2000     # cooperative per-detector time budget

# === transcription (optional) ===
# Controls how Telegram VOICE NOTES become text. If you never send voice notes,
# ignore this whole block — everything else works exactly as before.
#
# You need ONE engine. Two ways to get one:
#
#   Cloud — recommended, about a minute to set up, transcribes in seconds:
#     put GROQ_API_KEY=<free key from https://console.groq.com/keys> in
#     ~/.pa/secrets.env and restart the bot. Nothing to install locally.
#     OPENAI_API_KEY and DEEPGRAM_API_KEY work the same way.
#
#   Local — fully offline, audio never leaves your machine, but SLOW:
#     install Phonon-2 (pip install fermion-research "transformers>=5.9", English
#     only) or the heavier local Whisper (the \`transcription\` Python package plus
#     ffmpeg), then set engine_preference: local below. Expect several MINUTES
#     per voice note on CPU.
#
# Full walkthrough: docs/CONFIGURATION.md (post-WP-12: the bot guide was retired) "Voice messages (speech to text)"
# Something broken?  docs/TROUBLESHOOTING.md "Voice-message transcription"
#
# transcription:
#   # auto   = use a cloud engine when an API key is set, otherwise fall back to local
#   # cloud  = cloud only; fail rather than fall back to local if every provider fails
#   # local  = local only (Phonon-2 first, then Whisper); audio NEVER leaves this machine, even if API keys are set
#   # phonon = local Phonon-2 only; audio NEVER leaves this machine, even if API keys are set
#   engine_preference: auto
#
#   # How the LOCAL engine runs. Ignored entirely when a cloud engine handles the note.
#   #   spawn      = one fresh Python process per voice note. Simple, nothing resident,
#   #                but it reloads the speech model every time — that is where the
#   #                minutes go.
#   #   persistent = start a background process on the first voice note that needs it,
#   #                keep the model in RAM (~230 MB and up) so later notes are much
#   #                faster, and shut it down after 10 idle minutes.
#   #                Persistent mode keeps only local Whisper warm; Phonon-2 always starts fresh.
#   # A deliberate, static choice: pa never switches modes on its own.
#   worker_mode: spawn
#
#   # Cloud providers to try, in order. Only providers whose API key is actually set
#   # are attempted, so listing all three is safe.
#   cloud_order: [groq, openai, deepgram]
#
#   # Pin the spoken language instead of auto-detecting (ISO 639-1, optionally
#   # region-qualified — e.g. "en" or "en-US"). The local engines (Phonon-2 and
#   # Whisper small.en) are English-only: a non-English language here paired with
#   # engine_preference: local or phonon is accepted but logs a config-load warning,
#   # since it will likely mistranscribe or transliterate rather than fail outright.
#   # Leave unset (null) to auto-detect.
#   language: null

# === routing fallback ladder (optional) ===
# With a model_router: block, a failed classification is answered by ONE
# fleet worker judging the same routing questions (the backup judge) before
# the deterministic floor serves. Merge these keys into your model_router:
# block — never add a second one.
# model_router:
#   ladder:
#     judge_fallback:
#       # worker: <name>        # optional pin; default = the first healthy table row
#       timeout_ms: 90000       # the judge's whole budget (5000-600000)
#       max_concurrent: 2       # machine-wide judge slots; a busy judge skips to the floor (1-8)

# === Voice inbox app (projects/voice-inbox) ===
# OPTIONAL KEYS below merge into the ACTIVE voice_inbox: block seeded at the
# bottom of this file — uncomment what you need, don't duplicate the block.
# The app server refuses to start until inbox_topic names the topic that
# receives new tasks (the seeded "0_0" lane below). Env overrides:
# VOICE_INBOX_PORT, VOICE_INBOX_INBOX_TOPIC, VOICE_INBOX_JWT_SECRET.
# voice_inbox:
#   port: 8787                      # binds 127.0.0.1 only
#   max_upload_mb: 25
#   session_ttl_hours: 168          # pairing session lifetime (7 days)
#   pairing_ttl_minutes: 10         # one-time pairing-code lifetime
#   filing_placement: shadow        # skill deliverables with no home ask the routing brain where they belong (shadow = record only; live = join or place them)

# === Conversation channels (fresh installs ship PWA-primary) ===
# Fresh installs are PWA-primary: telegram off, pwa on, mints to pwa lanes
# (0_<seq>; "0_0" is the seeded inbox lane). An absent channels: block
# resolves to telegram enabled / pwa off / mint channel telegram — existing
# installs upgrading keep exactly their current behavior; the flip below is
# only what pa init scaffolds for a NEW install.
channels:
  default_mint_channel: pwa
  telegram:
    enabled: false                 # fresh installs are PWA-primary; set true to opt telegram in
    control: false                 # the 1:1 ops DM lifeline; set true for pairing/doctor/restart over telegram DM
    # default_conversation: "<chatId>_0"   # required only when telegram.enabled: true — demotion +
    #                                  # delivery fallback AND the voice-inbox floor's default place
    #                                  # for unplaceable turns (2026-10-27 directive)
  pwa:
    enabled: true
    default_conversation: "0_0"
voice_inbox:
  inbox_topic: "0_0"               # the seeded pwa inbox lane; server refuses to start without it
`.trim();

const DEFAULT_SECRETS = `
# KEY=VALUE pairs injected into worker environment.
# See examples/secrets.env.example for the full annotated list of env vars
# the framework + sample skills consume.
#
# Required principal — the operator's stable id. Set this BEFORE pairing:
# any stable value works (it derives your voice-inbox tenant).
#   PA_OPERATOR_USER_ID=<your stable operator id>
#
# On Windows, Claude Code also needs:
#   CLAUDE_CODE_GIT_BASH_PATH=C:\\Program Files\\Git\\bin\\bash.exe
`.trim();

const DEFAULT_CODEX_SKILL_TRANSLATIONS = `{
  "patterns": [
    "deep[-_]plan",
    "deep[-_]recheck",
    "update[-_]brain",
    "claude[-_]sync",
    "check[-_]brain",
    "simplify",
    "review",
    "security[-_]review"
  ]
}
`;

const DEFAULT_BRAIN_FILES = `{
  "root": "\${PA_FRAMEWORK_ROOT}",
  "files": []
}
`;

const DEFAULT_EXEMPT_JSON = `{}`;


import { join } from 'path';
import { runProvisionLadder } from '../lib/provision.js';

/** The scaffold's run-only git_workflow block, as written by DEFAULT_CONFIG. */
const GIT_WORKFLOW_SCAFFOLD_LF = 'git_workflow:\n  enabled: false';

/** The materialized cadence block for an own-repo/fork "yes" (phase 3, C9):
 *  enabled + the explicit end-of-day cadence. The cadence value is assembled
 *  from a constant so this source file keeps exactly one literal match for
 *  the scaffold's `commit:` line (the WP-D grep gate pins it at 1).
 *  The `push: false` line (pushcad wave, 2026-11-18) carries the knob with the
 *  shipped default: the scaffold never auto-enables pushes; the operator opts
 *  in by flipping git_workflow.push. */
function materializedGitWorkflowBlock(): string {
  const commitCadence = 'end_of_day';
  return `git_workflow:\n  enabled: true\n  commit: ${commitCadence}\n  report: quiet\n  push: false`;
}

/** Byte-replace the scaffold's `git_workflow:\n  enabled: false` block with
 *  the materialized block (CRLF-preserving; returns the input unchanged when
 *  the scaffold block is absent — a pre-existing user config is never
 *  touched). */
export function materializeGitWorkflowEnabled(text: string): string {
  if (text.includes(GIT_WORKFLOW_SCAFFOLD_LF)) {
    return text.replace(GIT_WORKFLOW_SCAFFOLD_LF, materializedGitWorkflowBlock());
  }
  const scaffoldCrlf = GIT_WORKFLOW_SCAFFOLD_LF.replace(/\n/g, '\r\n');
  if (text.includes(scaffoldCrlf)) {
    return text.replace(scaffoldCrlf, materializedGitWorkflowBlock().replace(/\n/g, '\r\n'));
  }
  return text;
}

export async function initCommand(opts?: {
  provision?: boolean;
  /** Test seam: bypasses PATH discovery (default: discover()). */
  provisionDiscovery?: Discovery;
  /** Test seam: replaces the readline console IO (default: console + stdin). */
  provisionIo?: ProvisionIo;
}): Promise<void> {
  // `pa init --provision` runs the capability ladder (WP-C3) after scaffolding.
  // The flag is read here — not in the CLI dispatch — so the scaffold-only
  // default path stays byte-for-byte what it was.
  const wantProvision =
    opts?.provision === true || process.argv.slice(2).includes('--provision');
  const home = paHome();
  console.log(`Initializing PA at ${home}...`);

  await mkdir(home, { recursive: true });
  await mkdir(skillsDir(), { recursive: true });
  await mkdir(logsDir(), { recursive: true });
  await mkdir(draftsDir(), { recursive: true });

  const cp = configPath();
  let wroteConfig = false;
  try {
    await access(cp);
    console.log(`[skip] config.yaml already exists.`);
  } catch {
    await writeFile(cp, DEFAULT_CONFIG, 'utf8');
    wroteConfig = true;
    console.log(`[+] Created config.yaml`);
  }

  const sp = secretsPath();
  try {
    await access(sp);
    console.log(`[skip] secrets.env already exists.`);
  } catch {
    await writeFile(sp, DEFAULT_SECRETS, 'utf8');
    console.log(`[+] Created secrets.env`);
  }

  const codexTranslationsPath = join(home, 'codex-skill-translations.json');
  try {
    await access(codexTranslationsPath);
    console.log(`[skip] codex-skill-translations.json already exists.`);
  } catch {
    await writeFile(codexTranslationsPath, DEFAULT_CODEX_SKILL_TRANSLATIONS, 'utf8');
    console.log(`[+] Created codex-skill-translations.json (8 default skill patterns)`);
  }

  const brainFilesPath = join(home, 'brain-files.json');
  try {
    await access(brainFilesPath);
    console.log(`[skip] brain-files.json already exists.`);
  } catch {
    await writeFile(brainFilesPath, DEFAULT_BRAIN_FILES, 'utf8');
    console.log(`[+] Created brain-files.json (empty; opt-in for the update-brain sample skill)`);
  }

  const topicOwnershipRegistryPath = join(home, 'topic-ownership-registry.json');
  try {
    await access(topicOwnershipRegistryPath);
    console.log(`[skip] topic-ownership-registry.json already exists.`);
  } catch {
    await writeFile(topicOwnershipRegistryPath, '{}', 'utf8');
    console.log(`[+] Created topic-ownership-registry.json (empty; optional topic-ownership registry — see config.example.yaml)`);
  }

  const topicBrainsDir = join(home, 'topic-brains');
  try {
    await access(topicBrainsDir);
    console.log(`[skip] topic-brains directory already exists.`);
  } catch {
    await mkdir(topicBrainsDir, { recursive: true });
    console.log(`[+] Created topic-brains directory`);
  }

  const exemptJsonPath = join(topicBrainsDir, 'EXEMPT.json');
  try {
    await access(exemptJsonPath);
    console.log(`[skip] topic-brains/EXEMPT.json already exists.`);
  } catch {
    await writeFile(exemptJsonPath, DEFAULT_EXEMPT_JSON, 'utf8');
    console.log(`[+] Created topic-brains/EXEMPT.json (empty exemption registry)`);
  }

  // Channel wave W5 (D7): seed the reserved pwa inbox lane 0_0 — the shipped
  // config's voice_inbox.inbox_topic + pwa.default_conversation point at it.
  // Idempotent: a pre-seeded or operator-edited row is left untouched.
  try {
    const { seedPwaInboxLane } = await import('../lib/topic-registry.js');
    const seeded = await seedPwaInboxLane();
    console.log(seeded === 'seeded'
      ? `[+] Seeded pwa inbox lane 0_0 (the "0_0" registry row voice_inbox.inbox_topic names)`
      : `[skip] pwa inbox lane 0_0 already present.`);
  } catch (err) {
    // Seeding failure never aborts the scaffold — verify-install flags a
    // missing 0_0 as a WARN with "run `pa init` to seed" as the fix.
    console.log(`[warn] pwa inbox lane 0_0 not seeded: ${err instanceof Error ? err.message : String(err)}`);
  }

  const routingPolicyPath = join(home, 'routing-policy.md');
  try {
    await access(routingPolicyPath);
    console.log(`[skip] routing-policy.md already exists.`);
  } catch {
    await writeFile(routingPolicyPath, DEFAULT_ROUTING_POLICY, 'utf8');
    console.log(`[+] Created routing-policy.md (inactive until model_router.policy.enabled: true)`);
  }

  if (wantProvision) {
    const { discover } = await import('../lib/provision.js');
    const result = await runProvisionLadder({
      discovery: opts?.provisionDiscovery ?? (await discover()),
      io:
        opts?.provisionIo ?? {
          print: (line) => console.log(line),
          ask: async (question) => {
            const rl = await import('readline/promises');
            const iface = rl.createInterface({ input: process.stdin, output: process.stdout });
            try {
              return await iface.question(`${question} `);
            } finally {
              iface.close();
            }
          },
        },
    });
    // Phase 3 (C9): the keep-a-copy answer must MATERIALIZE. On "yes" from a
    // non-canonical origin, rewrite the freshly scaffolded git_workflow block
    // to enabled:true + the cadence keys before any other step can read it
    // (init owns the file it just wrote). A canonical origin (or "no", or a
    // pre-existing config) keeps the scaffold's enabled:false (C13).
    if (result.gitWorkflow && wroteConfig) {
      const { gitRemoteUrl, resolveGitWorkflowEnabled } = await import('../lib/git-cadence.js');
      const originUrl = await gitRemoteUrl(process.cwd(), 'origin');
      if (resolveGitWorkflowEnabled(undefined, originUrl).enabled) {
        const scaffold = await readFile(cp, 'utf8');
        const materialized = materializeGitWorkflowEnabled(scaffold);
        if (materialized !== scaffold) {
          await writeFile(cp, materialized, 'utf8');
          console.log('[+] git_workflow enabled in config.yaml — end-of-day commit on, push off (flip git_workflow.push to opt in)');
        }
      }
    }
  }

  console.log('\n========================================');
  console.log('Initialization complete.');
  console.log('========================================');
  console.log('');
  console.log('Next steps:');
  console.log('');
  console.log('  Important — read first: docs/CONVENTIONS.md covers file-placement rules.');
  console.log('  Personal docs go OUTSIDE the repo (~/Documents/personal-imports/),');
  console.log('  not at the repo root. For deployment patterns, see docs/DEPLOYMENT.md.');
  console.log('');
  console.log('  0. Set PA_OPERATOR_USER_ID in', sp);
  console.log('     — the operator principal; set this before pairing (`pa pair`');
  console.log('     or the app\'s pair flow needs it).');
  console.log('');
  console.log('  1. Adjust worker `command` paths in', cp);
  console.log("     if your LLM CLIs aren't in PATH. See docs/WORKERS_GUIDE.md.");
  console.log('');
  console.log('  2. Copy a sample skill:');
  console.log('       Bash:       cp -r examples/skills/reminders ~/.pa/skills/');
  console.log('       PowerShell: Copy-Item -Recurse examples/skills/reminders ~/.pa/skills/');
  console.log('     See docs/SKILLS_GUIDE.md.');
  console.log('');
  console.log('  3. Verify: `pa health` should report every check as PASS or WARN.');
  // The init "alive message" arm (a Telegram verification send, D8) died with
  // the bot at WP-12 — `pa health` is the install's delivery probe now.
}
