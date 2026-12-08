# pa-framework — Quickstart

> Goal: get a stranger from `git clone` to a running skill + operator-card delivery in ~30 minutes.

> **Before you start**: read [`docs/CONVENTIONS.md`](CONVENTIONS.md) for the file-placement rules so personal data doesn't accidentally land in a tracked location. For deployment patterns (simple fork vs dual-`.git`), see [`docs/DEPLOYMENT.md`](DEPLOYMENT.md).

New here? [`docs/FEATURES.md`](FEATURES.md) is the one-screen inventory of everything the framework does, each row linked to the section of this guide that shows it working.

## 1. Prerequisites

- **Node.js 22+** (the framework uses ES modules with Node native test runner). Install it from [nodejs.org/en/download](https://nodejs.org/en/download), then check with `node --version`.
- **Python 3.11+** (only if you'll use Python-based skills like the sample `daily-mail-brief`).
- **PowerShell 7+** on Windows. On Linux/macOS any POSIX shell (bash/zsh) is sufficient — no PowerShell needed.
- **systemd** on Linux (optional, for service supervision).
- **At least one LLM CLI** in your PATH:
  - [Claude Code](https://github.com/anthropics/claude-code) (`claude`)
  - [OpenAI Codex](https://github.com/openai/codex) (`codex`)
  - Or a Claude alternative like zClaude.
- (WP-12 note: the Telegram bot was retired — no Telegram account, bot token or chat ID is needed. Delivery is the voice-inbox pwa card; a Google account is needed only for the widget sign-in flow.)
- **Optional**: a Google OAuth client (for the `daily-mail-brief` sample's Gmail access). See [`examples/oauth/README.md`](../examples/oauth/README.md) for the full setup walkthrough.

## 2. Build

These commands work identically on Windows (PowerShell 7+), macOS, and Linux:

```bash
git clone https://github.com/<owner>/personal-agent-os.git pa-framework
cd pa-framework

# pa orchestrator
cd pa && npm install && npm run build && cd ..

# (the telegram bot build step died with the bot tree at WP-12)
```

Both should compile with zero errors. If TypeScript errors fire, you likely have a Node version mismatch — verify with `node --version`.

## 3. Initialize `~/.pa/`

```powershell
node pa/dist/bin/pa.js init
```

This scaffolds:

- `~/.pa/config.yaml` — worker definitions. Two are active: `claude` (priority 1) and `codex` (priority 2). A commented-out `opencode` free-tier example is there to enable. Adjust paths and priorities to taste.
- `~/.pa/secrets.env` — empty env-var file
- `~/.pa/skills/`, `~/.pa/logs/`, `~/.pa/skill-drafts/` — runtime directories
- `~/.pa/codex-skill-translations.json` — codex `/skill` → `$skill` translation patterns
- `~/.pa/brain-files.json` — opt-in config for the `update-brain` sample skill
- `~/.pa/topic-brains/EXEMPT.json` — empty exemption registry for per-topic brain enrollment

It prints a "Next steps" block at the end with specific docs to read.

**Timestamps and timezone:** pa renders human-facing timestamps in UTC by
default. Set `PA_TZ_OFFSET_MINUTES` to the minutes east of UTC you want (for
example `330` (five and a half hours east of UTC), `-480` for PST, `0` for UTC)
and every scheduler,
log and digest timestamp follows it. Log lines carry the numeric offset of the
configured timezone — for example `2026-11-26 09:40 +00:00` — never a locale
label.

## 4. Configure secrets

Edit `~/.pa/secrets.env`. **At minimum**, set:

```
PA_OPERATOR_USER_ID=<your stable operator id>
```

For the `daily-mail-brief` sample, additionally:

```
PA_FRAMEWORK_ROOT=/path/to/your/pa-framework/clone   # absolute path; used by ${VAR} interpolation in example skills
OBSIDIAN_BRIEFS_DIR=/path/to/your/obsidian/Mail Briefs  # optional; if unset, archival is skipped
```

For optional personalization of the bot's prompt:

```
PA_USER_NAME=YourName                                 # default: "the user"
PA_LOGS_DIR_HINT=~/.pa/logs/<skill>/                  # logs path shown to the LLM
PA_BRIEFS_DIR=/path/to/notes/Mail Briefs              # only set if you want the briefs hint visible
# (WP-12: deliveries are voice-inbox pwa cards; PA_ALERTS_CHAT_ID is legacy provenance)
PA_ALERTS_THREAD_ID=<forum thread ID, or 0 for general>
```

See `examples/secrets.env.example` for the full annotated list.

For voice notes (optional — the engine transcribes them): get a free key at https://console.groq.com/keys and add `GROQ_API_KEY=<your key>`. See `docs/CONFIGURATION.md` "Voice transcription env vars" for the full setup, including the fully-offline local alternative.

## 5. OAuth setup (if using Gmail-based skills)

If you'll run the `daily-mail-brief` sample or any other Gmail-using skill, set up Google OAuth now. Skip this section if you're not using Gmail/Drive/Docs.

Install Python deps:

```
pip install -r examples/oauth/requirements.txt
```

Copy the OAuth helpers to PA_HOME (where skills load them from):

```powershell
# PowerShell
Copy-Item examples/oauth/google_auth.py $HOME/.pa/google_auth.py
Copy-Item examples/oauth/reauth_google.py $HOME/.pa/reauth_google.py
```

```bash
# Bash / POSIX
cp examples/oauth/google_auth.py ~/.pa/google_auth.py
cp examples/oauth/reauth_google.py ~/.pa/reauth_google.py
```

Get your OAuth credentials JSON from Google Cloud Console — visit https://console.cloud.google.com → APIs & Services → Credentials → Create Credentials → OAuth Client ID → **Desktop app** → Download JSON → save as `~/.pa/google-credentials.json`. See [`examples/oauth/README.md`](../examples/oauth/README.md) for the full walkthrough (consent screen setup, scopes, troubleshooting).

Run the one-time auth flow:

```powershell
python ~/.pa/reauth_google.py
```

A browser window opens — sign in, approve scopes, and the token is written to `~/.pa/google-token.json`.

## 6. Configure workers

Edit `~/.pa/config.yaml`. The default scaffolded config assumes your worker CLIs are in PATH. If yours are at custom paths (common on Windows), adjust the `command` field:

```yaml
workers:
  - name: claude
    command: C:/Users/you/AppData/Roaming/npm/claude.cmd  # Windows example
    # OR: command: /usr/local/bin/claude                   # POSIX example
    args: ["-p", "--dangerously-skip-permissions", "--output-format", "stream-json", ...]
    ...
```

Full schema in `docs/CONFIGURATION.md`. Annotated example in `examples/config.yaml.example`.

## 7. Register your first skill

Copy the minimal sample:

```powershell
# PowerShell
Copy-Item -Recurse examples/skills/reminders ~/.pa/skills/

# Bash
cp -r examples/skills/reminders ~/.pa/skills/
```

Verify it loads:

```
node pa/dist/bin/pa.js list
```

You should see `reminders` listed with cron `* * * * *`.

## 8. Run it

Dry-run:

```
node pa/dist/bin/pa.js run reminders
```

If `~/.pa/skills/reminders/reminders.json` is empty or missing, the script exits cleanly (no due reminders). Add a test reminder:

```json
[
  {
    "due_at": "2026-05-21T00:00:00Z",
    "message": "test reminder from pa-framework",
    "conversation": "0_0"
  }
]
```

Save as `~/.pa/skills/reminders/reminders.json`. Run again — the delivery lands as your operator card (voice-inbox).

## 9. Health check

```
node pa/dist/bin/pa.js health
```

Should report most checks as `PASS` or `WARN`. Failures come with actionable hints (see `docs/TROUBLESHOOTING.md`).

## 10. Open the voice-inbox app

The operator surface is the voice-inbox pwa (it serves the inbox lane and the
Google sign-in flow). Start it per `docs/voice-inbox-operations.md`; the
former bot start steps (run-bot.ps1/sh, systemd/launchd templates, the
`pa bot restart` verb and the bot-instructions append-system-prompt wiring)
were removed with the bot tree at WP-12.

## 11. Schedule recurring runs

Every `pa …` command in this guide can be run two ways. Before installing globally, use `node pa/dist/bin/pa.js …` from the clone. After `npm install -g .` inside `pa/`, the short form `pa …` works from anywhere. Scheduling needs the global install (see the PATH note below).

```
node pa/dist/bin/pa.js schedules sync
```

Works on all platforms:

- **Windows**: registers one `PA-Catchup` task in Windows Task Scheduler. Every minute its hidden VBScript launcher starts `pa catchup --loop` when it is not running, and restarts it when its progress stamps go stale.
- **macOS / Linux**: upserts one `PA-Catchup` crontab entry that runs a generated watchdog script every minute with the same start-or-restart logic.

**Running a second install?** The task/cron name is the plain `PA-Catchup` only when `PA_HOME` resolves to the default `~/.pa` (whether left unset, or explicitly set to that same path). Any OTHER resolved `PA_HOME` (see [`docs/CONFIGURATION.md`](CONFIGURATION.md#pa_home-env-var) — testing, a second personal/work instance, containers) gets a short hash suffix unique to that path instead, so two installs on the same OS user account never overwrite each other's schedule. Use `pa schedules list` to see the exact name your install actually registered.

The loop checks for overdue skills every minute and fires them (details: `docs/catchup-watchdog.md`).

> **macOS / Linux cron PATH note:** cron runs with a minimal `PATH`. If `pa` isn't in `/usr/bin` or `/usr/local/bin`, the cron entry may fail silently. Run `which pa` to see the resolved path — `pa schedules sync` uses that full path in the registered cron lines. If `pa` isn't on `PATH` at all, install it globally (`npm install -g .` inside `pa/`) before syncing — `pa schedules sync` fails loud (prints an actionable error and exits non-zero) rather than registering a task/cron entry pointed at a bare `pa` that could never resolve. **Windows** has the identical PATH requirement: run `npm install -g .` inside `pa\` first, or `pa schedules sync` fails loud there too instead of silently registering a broken hourly-forever task.

## 12. Going further: deploying your own version

To set up your own deployment (your own private repo seeded with the framework, or a dual-`.git` setup if you contribute substrate fixes upstream), see [`docs/DEPLOYMENT.md`](DEPLOYMENT.md). It documents two patterns:

- **Pattern A — Simple fork** (recommended for most users): one private repo containing the framework + your personal additions.
- **Pattern B — Dual-`.git`** (advanced): two `.git` directories in one working tree, for contributors who push substrate fixes back to the public framework.

### Run-only vs GitHub user (the git switch)

The framework defaults to **run-only**: no skill ever commits, pushes, or reverts on your behalf. `pa init` writes this into `~/.pa/config.yaml`:

    git_workflow:
      enabled: false

If you keep your deployment in a git repo (Pattern A/B above) and want snapshot commits and the autonomous code-fix lane, flip it to `true` — that is the only switch. Skills probe it with `pa git-guard` (exit 0 = allowed); `update-brain` then makes its snapshot commits and the `self-improver` example enables its code-fix lane. See [`docs/CONFIGURATION.md`](CONFIGURATION.md) § `GitWorkflowConfig`.

## 13. Your assistant has a brain

The framework ships with a brain system — knowledge stores and nightly maintenance loops that keep your assistant grounded in how your projects actually work.

### What ships

- **`~/.pa/brain-files.json`** — config that enrolls project CLAUDE.md files for nightly sweeps (opt-in; empty by default)
- **`~/.pa/topic-brains/`** — per-topic knowledge store where each Telegram conversation's distilled facts live (one BRAIN.md per topic, plus an INDEX.md registry)
- **Two example skills** — `update-brain` (sweeps enrolled project brains) and `topic-brain-distill` (nightly per-topic memory consolidation); copy them into `~/.pa/skills/` to adopt (see below)

### The knowledge loop

Each night, the `topic-brain-distill` skill processes every active topic:

1. **Distill** recent turns → extract facts, decisions, and pointers
2. **Write** to `~/.pa/topic-brains/{chatId}_{threadId}/BRAIN.md` (stamped with covers-through date)
3. **Inject pointers** into the next prompt — the bot routes to topic-specific knowledge automatically

For project-level knowledge, `update-brain` sweeps all enrolled `CLAUDE.md` files nightly, keeping architecture decisions, gotchas, and conventions fresh in the agent's context.

### The behavior loop

The `self-improver` example skill analyzes run logs, failures, and the alert census — proposing and applying fixes with a validation floor and rollback-able commits. See [`docs/SKILLS_GUIDE.md`](SKILLS_GUIDE.md) for the full loop description.

### Self-modularization

Give your projects their own brains:

1. **Add a project** — give it a `README.md` and copy `examples/brain/CLAUDE.template.md` as its `CLAUDE.md`
2. **Enroll it** — add the project to `~/.pa/brain-files.json` (the template's header shows the format)
3. **Add a skill** — `update-brain` picks it up automatically on the next nightly run

### Adopt the example skills

```powershell
# PowerShell
Copy-Item -Recurse examples/skills/update-brain ~/.pa/skills/
Copy-Item -Recurse examples/skills/topic-brain-distill ~/.pa/skills/
Copy-Item -Recurse examples/skills/self-improver ~/.pa/skills/

# Bash / POSIX
cp -r examples/skills/update-brain ~/.pa/skills/
cp -r examples/skills/topic-brain-distill ~/.pa/skills/
cp -r examples/skills/self-improver ~/.pa/skills/
```

Verify: `node pa/dist/bin/pa.js list` shows all three with their nightly crons.

Both `update-brain` and `self-improver` are git-optional: with the run-only default (`git_workflow.enabled: false`, see §12) they run file-only — no snapshot commits, no autonomous code-fix commits. Flip the switch before adopting them if you want the git behavior.

Five more example skills ship in `examples/skills/` — three ops watchdogs (worker-capability-watch, rate-limit-retrospective, human-gated-blocker-watch), the injection-redteam regression test, and brain-recheck (brain audit). One-liners and links: [`docs/FEATURES.md`](FEATURES.md).

## Next steps

- Read [`docs/SKILLS_GUIDE.md`](SKILLS_GUIDE.md) to write your own skills.
- Read [`docs/WORKERS_GUIDE.md`](WORKERS_GUIDE.md) to add new worker CLIs.
- Read [`docs/CONFIGURATION.md (post-WP-12: the bot guide was retired)`](CONFIGURATION.md) — the Telegram setup doc was retired with the bot (WP-12).
- Read [`docs/DEPLOYMENT.md`](DEPLOYMENT.md) to plan your own deployment (simple fork or dual-`.git`).
- Read [`docs/CONVENTIONS.md`](CONVENTIONS.md) for file-placement rules (where personal data goes vs where framework code goes).
- Read [`docs/TROUBLESHOOTING.md`](TROUBLESHOOTING.md) if `pa health` shows failures.
