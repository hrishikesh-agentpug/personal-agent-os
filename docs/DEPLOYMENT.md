# Deploying your own pa-framework

> Audience: anyone setting up their own pa-framework deployment — most users (Pattern A), or contributors who maintain substrate (Pattern B).

The framework is published as `<owner>/personal-agent-os`. To use it for your own assistant, you'll want a deployment that:

- Lets you add personal projects, skills, and data without leaking them to the public framework.
- Stays in sync with substrate updates from the canonical repo.
- Matches your collaboration needs (solo use? contributing back? team?).

This doc covers two patterns. Pick one based on how you'll work.

---

## §1 Two patterns at a glance

| | **Pattern A — Simple fork** | **Pattern B — Dual-`.git`** |
|---|---|---|
| **Repos** | 1 (your private fork/copy) | 2 (1 public substrate + 1 private companion, same working tree) |
| **Difficulty** | Easy — standard Git workflow | Advanced — manages two `.git` directories |
| **Best for** | Most users; quick personal deployment | Contributors who actively push substrate fixes back upstream |
| **Substrate updates** | `git pull upstream main` | `git pull` on the public side only |
| **Risk of leaking personal data** | Low — single private repo | Low if `.gitignore-private` whitelist is correct; needs care |

**Decision rule:** Just want to use the framework + add your own skills? Pattern A. Want to contribute substrate fixes back upstream while keeping personal stuff private? Pattern B.

---

## §2 Pattern A: Simple fork (recommended for most)

A single private repo seeded with the framework. You commit everything (substrate + personal) to it. To pull upstream substrate updates, add `<owner>/personal-agent-os` as a remote and merge.

### Option A1 — Fork-then-private (fork the public repository)

1. Visit `https://github.com/<owner>/personal-agent-os` and click **Fork**.
2. The fork is created as PUBLIC (GitHub's default for forks of public repos).
3. Go to your fork's **Settings → Danger Zone → Change repository visibility → Make private** and confirm.
4. Clone locally:
   ```powershell
   git clone https://github.com/<you>/personal-agent-os.git pa-framework
   cd pa-framework
   ```

### Option A2 — Import to a fresh private repo (always works)

Use this if you want a clean independent repo rather than a fork:

1. Create a new empty PRIVATE repo on GitHub (e.g., `<you>/my-pa`). Don't initialize with a README.
2. Clone the framework locally as a starting point:
   ```powershell
   git clone https://github.com/<owner>/personal-agent-os.git my-pa
   cd my-pa
   ```
3. Repoint origin to your new private repo:
   ```powershell
   git remote remove origin
   git remote add origin https://github.com/<you>/my-pa.git
   git push -u origin main
   ```

Now you have an independent private repo seeded with the framework's current state.

### Customizing

- **Skills you run**: `~/.pa/skills/<your-skill>/` (outside the repo, in `PA_HOME`).
- **Personal projects (code you write)**: `projects/<your-name>/` inside your private repo. Since the whole repo is private, personal projects stay private.
- **Personal data (medical, financial, family, photos)**: outside the repo entirely → `~/Documents/personal-imports/<date>/` per [`CONVENTIONS.md`](CONVENTIONS.md).
- **Runtime state** (config, secrets, profile, logs): `~/.pa/` — `PA_HOME`, outside the repo.

### Pulling substrate updates

Add the canonical pa-framework as an `upstream` remote, then merge updates:

```powershell
git remote add upstream https://github.com/<owner>/personal-agent-os.git
git fetch upstream
git merge upstream/main
```

If you've modified files that the upstream also changed (e.g., you customized `pa/src/foo.ts`), resolve the conflicts manually. For substrate files you don't touch, the merge is clean.

## pa update

`pa update [--dry-run]` replaces the bare `git pull upstream main` for Pattern A installs. It fetches (`upstream` if that remote exists, else `origin`), diffs against `<remote>/main`, and:

1. Refuses before merging when the incoming files overlap locally modified ones — commit them first (the end-of-day commit can do this).
2. Merges with abort-on-conflict: a conflict restores the pre-merge tree; the checkout is never left mid-merge.
3. Rebuilds `pa/`, then runs `verify-install`; a DEGRADED or FAIL verdict aborts (the merge is already landed at that point).
4. Refreshes integrations (`pa integration sync`); a failure there is a warning, not an abort.

`--dry-run` prints the incoming files and exits without merging, building, or verifying. The command is manual-only — nothing schedules it.

Auto-enable: when `git_workflow.enabled` is unset in `config.yaml`, the nightly end-of-day commit enables itself on your own repo/fork and stays off when origin is the canonical framework repo; an explicit `enabled: false` always wins.

The `git_workflow.push` knob (default false) opts the same nightly job into also pushing `origin/main` once a day — commits stay automatic either way. When enabled, the job dispatches `pa/scripts/push-cadence.mjs` (state in `<PA_HOME>/push-cadence-state.framework.release.json`), which first compares `git ls-remote origin main` with local HEAD and skips the night when they match, so quiet nights never spend a run. Divergent nights run the deterministic child `pa/scripts/push-flow-run.mjs`, and the LLM push skill wakes only when a gate comes back red. A failed night pages once, keyed `push-cadence-failed:framework:release`; a second consecutive night escalates the subject with the count.

Every night is journaled at `<PA_HOME>/push-flow-journal/framework.release/<runId>.json`, and each step records its own sha. A killed or rebooted night resumes from the first incomplete step through the `push-flow-resume` maintenance job, which re-spawns the wrapper with `--resume <journalPath>`. Because detached spawns inherit the SYSTEM environment only, write the one-time env pin `<PA_HOME>/push-flow-env.json` from an interactive session (capture `PATH` + `APPDATA`) so the runner's child spawns are tool-complete. [`release-flow.md`](release-flow.md) is the single description of the flow itself: the branches, the records, the nightly steps, the jobs and the supervision around them.

---

## §3 Pattern B: Dual-`.git` (advanced — for substrate contributors)

Two `.git` directories in the same working tree. Substrate files tracked by BOTH (so you can push fixes back upstream). Personal additions tracked only by the private repo.

> **⚠️ REAL RISK, READ BEFORE YOU BUILD THIS**: the maintainer's own deployment ran exactly this pattern for years. Two `git --git-dir=X --work-tree=.` repositories pointed at the same physical files. It caused two separate data-loss incidents, on 2026-07-21 and 2026-08-05.

> A branch checkout on one repository silently reverted or deleted files the other one needed. Git has no concept of a path being tracked by a second repository. The second incident destroyed dozens of files, and they came back only because the other repository's `HEAD` still held them.

> The maintainer moved off this topology after that. The internal incident record of 2026-08-05 carries the full account and the structural fix: a separate, independently-cloned directory instead of a second git-dir on the same files.

> **If you build Pattern B as described below, you adopt the retired, incident-prone version of this pattern.** The instructions stay because some contributors still want the interleaved-whitelist workflow it enables. The safety discipline applies either way: never run a checkout or reset on one side before confirming the other side's working tree is clean (`git status --porcelain` empty). Never leave either repository on a branch other than its intended default between operations.

> If you do not need substrate files interleaved with personal files, keep your private companion in its own separate directory. Sync the two explicitly, for example with `git archive | tar -x`. A checkout in one directory can never reach files in another, so that layout cannot suffer this failure mode at all.

### Step-by-step

1. **Clone the framework as your `.git/`** (your working tree's primary remote = public substrate):
   ```powershell
   git clone https://github.com/<owner>/personal-agent-os.git pa-framework
   cd pa-framework
   ```

2. **Initialize a separate `.git-private/`** in the same working tree:
   ```powershell
   git --git-dir=.git-private --work-tree=. init --initial-branch=main
   git --git-dir=.git-private config core.worktree "$(pwd)"
   git --git-dir=.git-private config core.excludesFile "$(pwd)/.gitignore-private"
   git --git-dir=.git-private config core.autocrlf false
   git --git-dir=.git-private config user.email "<your-email>"
   git --git-dir=.git-private config user.name "<your-name>"
   ```

3. **Create `.gitignore-private`** as a whitelist (deny everything, then `!` re-include personal paths). Pattern follows the maintainer's `.gitignore-public` (in the public framework repo's root) — adapt to your needs. Skeleton:
   ```gitignore
   # .gitignore-private — whitelist personal additions; deny everything else
   /*

   # Re-include personal projects + plans + brain files
   !/.gitignore-private
   !/projects/
   !/plans/
   !/BACKLOG.md
   !/CLAUDE.md
   !/MEMORY.md

   # Inside projects/: only YOUR personal projects (deny the substrate ones)
   projects/*
   !projects/<your-name>/

   # Universal noise excludes
   **/__pycache__/
   **/venv/
   **/node_modules/
   **/dist/
   ```

4. **Create wrapper scripts** for ergonomic ops:

   `git-private.cmd` (Windows):
   ```batch
   @echo off
   git --git-dir="%~dp0.git-private" --work-tree="%~dp0." %*
   ```

   `git-private.ps1` (PowerShell / cross-platform):
   ```powershell
   $repoRoot = Split-Path -Parent $PSCommandPath
   & git --git-dir="$repoRoot\.git-private" --work-tree="$repoRoot" @args
   ```

5. **Create a private repo on GitHub** for the private side (e.g., `<you>/my-pa-private`). Add as remote:
   ```powershell
   ./git-private remote add origin https://github.com/<you>/my-pa-private.git
   ```

6. **Verify the whitelist works** BEFORE any commit:
   ```powershell
   ./git-private status
   ```
   Should list only personal files. If it lists substrate files (e.g., `pa/src/foo.ts`), your `.gitignore-private` is too permissive — fix before committing.

### Daily workflow

- **Substrate edit (e.g., bug fix in `pa/src/`)**: `git add pa/src/foo.ts && git commit && git push` — goes to the public substrate (your fork or PR-target).
- **Personal edit (e.g., your project under `projects/<your-name>/`)**: `./git-private add projects/<your-name>/foo.py && ./git-private commit && ./git-private push` — goes to your private companion.
- **The same working tree serves both repos**; commit to whichever based on what changed.

### Substrate updates

Same as Pattern A's upstream pull pattern, but on the `.git/` side: `git fetch origin && git merge origin/main`.

---

## §4 Where files go

For the full file-placement decision tree, see [`CONVENTIONS.md`](CONVENTIONS.md). Quick essentials:

| What | Where |
|---|---|
| Framework code (CLI / worker / lib / bot) | `pa/src/` or `projects/telegram-bot/src/` — substrate, shared |
| Your personal projects | `projects/<your-name>/` inside your private repo |
| Skills you run | `~/.pa/skills/<name>/` — outside repo, in `PA_HOME` |
| Runtime config + secrets | `~/.pa/config.yaml`, `~/.pa/secrets.env` — outside repo |
| Runtime OAuth helpers + resume hook | `~/.pa/google_*.json`, `~/.pa/google_auth.py`, `~/.pa/oauth_resume_hook.py` — outside repo |
| Personal docs (medical, financial, family) | `~/Documents/personal-imports/<date>/` — outside repo |
| Ad-hoc / throwaway / WIP scripts | `scratch/` — inside repo but gitignored (both repos) |
| Framework docs (you author for community) | `docs/` — substrate, shared |
| Personal plans / brain / backlog | `plans/`, `CLAUDE.md`, `MEMORY.md`, `BACKLOG.md` — private only |

If you use the Telegram/mobile Google auth flow, deploy `projects/google-oauth-redirect/` to any static HTTPS host. Keep the OAuth client JSON, the token file, the pending-auth state and the resume hook under `~/.pa/`, never inside either repository.

---

## §4b POSIX parity (macOS / Linux)

The scheduling surfaces this doc and the guides describe lean on Windows Task
Scheduler names, but every one of them has a POSIX equivalent, and the tooling
is platform-aware:

- **Recurring runs**: `pa schedules sync` registers a Task Scheduler task on
  Windows and upserts an equivalent crontab entry on macOS/Linux — both run a
  generated watchdog script every minute with the same start-or-restart logic.
  `pa schedules list` shows what your install actually registered.
- **Telegram bot auto-restart**: a Windows install registers the bot as a Task
  Scheduler task; on Linux, [`CONFIGURATION.md`](CONFIGURATION.md) documents a systemd
  unit, and on macOS a launchd LaunchAgent (canonical plist template under
  `examples/launchd/`). `pa bot restart` waits for whichever external
  supervisor brings the bot back — its messages name the generic platform
  supervisor, not Task Scheduler alone.
- **Reading Windows-specific text on POSIX**: log or doc lines that name Task
  Scheduler describe the platform-supervisor role; substitute your launchd /
  systemd / cron equivalent.

---

## §5 Choosing your deployment

A short flowchart:

```
Will you have personal data in your deployment?
├── Yes → keep your repo PRIVATE (both patterns support this)
└── No  → could use a public repo, but you probably want Pattern A anyway

Will you actively contribute fixes back to public substrate?
├── Yes → Pattern B (dual-`.git`): substrate changes can be pushed
│         independently of personal changes
└── No  → Pattern A: simpler workflow; you can still send PRs by
         cherry-picking commits, but it's not the optimized path

Need CI / GitHub Actions on the substrate?
├── Easier with Pattern A (single repo)
└── Workable with Pattern B but adds complexity (CI must know which
    `.git` to test against)
```

**Most users**: Pattern A, Option A1 (fork the public repository) or Option A2 (import it into a fresh private repository).

**Power users / substrate contributors**: Pattern B.

---

## See also

- [`QUICKSTART.md`](QUICKSTART.md) — build, configure, and run your first skill
- [`CONVENTIONS.md`](CONVENTIONS.md) — full file-placement rules
- [`CONFIGURATION.md`](CONFIGURATION.md) — Telegram bot setup
- [`CONFIGURATION.md`](CONFIGURATION.md) — `config.yaml` + `secrets.env` reference
- The maintainer's `.gitignore-public` (in the public framework's working tree) is the reference whitelist pattern for Pattern B's `.gitignore-private`
