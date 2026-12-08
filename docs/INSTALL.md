> **Post-WP-12 note (2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. Sections describing bot setup, the bot process, the Task Scheduler task, `pa bot` verbs, TELEGRAM_* envs and the bot log describe FROZEN HISTORY only — the live operator surface is the voice-inbox pwa card + the `pa notify` outbox floor.

# Install

One page to hand to your AI assistant. It installs this framework on your
computer, asks before it touches anything you already have, and tells you what
it did.

- **Section 1 is for you** — plain language, nothing technical.
- **Sections 2–5 are for the AI assistant** that performs the install. It
  follows the steps in order and checks the result of each one.

---

## 1. What you are installing (read this, or have your assistant read it aloud)

<!-- user-facing -->

This framework lets you run your own helper software on your own computer.
You talk to it in its built-in web inbox (a page it serves on your computer)
or on the command line — a chat account is optional, never required — and it
does recurring jobs for you: reminders, digests of your mail, and any routine
you describe as a short instruction file. One copy of your instructions can
run on any of several popular AI command-line helpers, so if one is busy or
rate-limited, another does the work.

What it needs: a computer you keep switched on, the free Node.js runtime
(version 22 or newer), and at least one supported AI command-line helper. If
you have none yet, the install can set up a free one with you.

What it will not do: it never changes your existing helper settings without
telling you, and it never keeps a change it cannot undo. Every change it
makes is written down in a running list, and one command restores your
previous setup exactly.

Messaging is optional. Without any chat account, everything still works:
answers land in the built-in web inbox (and as files in a folder on your
computer). The one thing every install needs is a pairing step (section S5a)
that links the inbox to your assistant — it takes under a minute and needs no
accounts.

Some extra instruction packs (daily summaries, watchguards, and similar
routines) are included but switched off. Nothing runs unless you turn it on.

<!-- /user-facing -->

---

## 2. Agent-facing install runbook

> The installing agent follows this section. Every step has an affirmative
> expected result; if a step fails, deliver the matching failure report from
> its "If it fails" line to the user verbatim, then stop. Do not skip ahead.

### 2.1 Prerequisite probes (run all, report all)

| # | Probe | Command (PowerShell) | Command (POSIX) | Expected result |
|---|---|---|---|---|
| P1 | OS | `$PSVersionTable.OS` / `%OS%` | `uname -s` | Windows, macOS, or Linux — all three supported |
| P2 | Node | `node --version` | `node --version` | first line starts with `v22.` or higher (`v23.`, `v24.` fine) |
| P3 | Python (optional) | `python --version` | `python3 --version` | `Python 3.11` or higher; absence is a WARN, not a stop (only Python-based sample skills need it) |
| P4 | Worker CLIs on PATH | `where.exe claude,codex,opencode,devin 2>$null` | `for c in claude codex opencode devin; do command -v $c; done` | prints at least one hit, or nothing — either outcome is fine; the ladder (§3) adapts |

If P2 fails: **"Your computer needs a free update named Node.js version 22 or
newer before this can be installed. Say the word and I will guide you
through getting it."**
If P4 finds nothing: expected — say **"I did not find a helper app on this
machine yet. I can set up a free one during install."**

### 2.2 Ordered steps

**S1 — Get the code.**

```powershell
git clone https://github.com/<owner>/personal-agent-os.git pa-framework
cd pa-framework
git log -1 --format=%H
```

```bash
git clone https://github.com/<owner>/personal-agent-os.git pa-framework
cd pa-framework && git log -1 --format=%H
```

Expected: a 40-character commit id prints. If it fails: **"I could not
download the code. The most common cause is no internet connection — may I
retry?"**

**S2 — Build the packages.** `pa` and `projects/voice-inbox` are REQUIRED
(the web inbox is the default surface); `projects/telegram-bot` is needed
ONLY when the user wants the Telegram surface or the ops-DM lifeline
(`channels.telegram.enabled` or `.control` — both ship off on fresh
installs).

```powershell
cd pa; npm install; npm run build; echo "PA_BUILD_EXIT=$LASTEXITCODE"; cd ..
cd projects/voice-inbox; npm install; npm run build; echo "INBOX_BUILD_EXIT=$LASTEXITCODE"; cd ../..
# Telegram/opt-in only: cd projects/telegram-bot; npm install; npm run build; echo "BOT_BUILD_EXIT=$LASTEXITCODE"; cd ../..
```

```bash
(cd pa && npm install && npm run build && echo PA_BUILD_EXIT=0) || echo PA_BUILD_EXIT=1
(cd projects/voice-inbox && npm install && npm run build && echo INBOX_BUILD_EXIT=0) || echo INBOX_BUILD_EXIT=1
# Telegram/opt-in only: (cd projects/telegram-bot && npm install && npm run build && echo BOT_BUILD_EXIT=0) || echo BOT_BUILD_EXIT=1
```

Expected: `PA_BUILD_EXIT=0` and `INBOX_BUILD_EXIT=0`, and the files
`pa/dist/bin/pa.js` and `projects/voice-inbox/dist/server.js` exist. A Node
version mismatch shows up here as compile errors — re-run probe P2 first. If
it fails: **"The setup step failed while preparing the program. I have saved
the error text so we can look at it together."**

**S3 — Scaffold the runtime home.**

```powershell
node pa/dist/bin/pa.js init
```

```bash
node pa/dist/bin/pa.js init
```

Expected: `~/.pa/config.yaml`, `~/.pa/secrets.env` and `~/.pa/skills/`
now exist, the command prints a "Next steps" block, and the topic registry
gains the seeded `0_0` "Inbox" lane (`[+] Seeded pwa inbox lane 0_0` in the
output). The scaffolded `channels:` block is PWA-primary by design —
`telegram.enabled: false`, `control: false`, pwa on, mints to `0_<seq>` lanes
— and `voice_inbox.inbox_topic: "0_0"`. If it fails:
**"The first-run setup did not finish. Nothing was changed outside its own
new folder, so retrying is safe."**

**S4 — Provision (runs the capability ladder, §3).** The assistant answers
the ladder's questions WITH the user, one question at a time — never
defaulting past a question.

```powershell
node pa/dist/bin/pa.js init --provision
```

```bash
node pa/dist/bin/pa.js init --provision
```

Expected, all of: a discovery line per CLI found (`claude`, `codex`,
`opencode`, `devin`); the ask flow (§3) completed with real answers; either
`state: configured` with the chosen set, or the exact floor line
`Your assistant runs but can't think yet`; and `~/.pa/outbox/` exists. If
the user declines everything, the floor line IS the success state — do not
treat it as an error. If the command itself fails: **"The part where I
connect things to each other stopped partway. Everything it had changed up
to that point is listed by `pa coexistence list`, and each item can be
undone."**

**S5 — Secrets floor.** Every install sets ONE required principal: add
`PA_OPERATOR_USER_ID=<any stable id>` to `~/.pa/secrets.env` (the scaffold
carries a commented placeholder line). On telegram-less installs any stable
value works — it derives the voice-inbox tenant and is the id `pa pair`
mints codes for. `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` are needed only
when the user opted into the Telegram surface or the ops DM — set them and
flip `channels.telegram.enabled`/`control` in `~/.pa/config.yaml` together.
Delivery floor: `~/.pa/outbox/` is created by S4 regardless.

**Bring your own key.** If the user has an API key from an AI provider and
wants the assistant to use it, they paste the key to you once. Write it as
`MY_PROVIDER_API_KEY=<the pasted key>` on its own line in
`~/.pa/secrets.env`. Then add the name `MY_PROVIDER_API_KEY` to the
`secret_allowlist` of the matching worker row in `~/.pa/config.yaml`, so
only that worker sees it. Never print the key back in your report.

**S5a — Start the inbox and pair it.** The web inbox server is mandatory on
a PWA-primary install (it serves the app, the API and the delivery cards).

```powershell
node projects/voice-inbox/dist/server.js --check   # config+ledger probe
# then serve in the background; Windows supervised path:
powershell -File projects/voice-inbox/scripts/run_server.ps1
# (POSIX: node projects/voice-inbox/dist/server.js &)
node pa/dist/bin/pa.js pair                        # mint a pairing code
```

```bash
node projects/voice-inbox/dist/server.js --check
node projects/voice-inbox/dist/server.js &
node pa/dist/bin/pa.js pair
```

Expected: `--check` prints `voice-inbox: config ok, ledger ok (schema v<N>)`,
the server answers on `http://127.0.0.1:8787`, and `pa pair` prints
`Pairing code: <8 chars>` — the operator opens the app and exchanges it
(`POST /api/v1/pair/exchange` on the served origin; on the same box
`POST /api/v1/pair` also mints, gated to loopback). If `pa pair` exits 2
naming `PA_OPERATOR_USER_ID`, finish S5 first.

**S6 — Health check.**

```powershell
node pa/dist/bin/pa.js health
```

```bash
node pa/dist/bin/pa.js health
```

Expected: on a PWA-primary install `bot-process` reads OK — "absent by
design" (`resolveBotMode` `'exit'`); the `secrets` check must not FAIL once
`PA_OPERATOR_USER_ID` is set (telegram secrets are not required when both
telegram switches are off). Log-check rows may WARN until the inbox serves
its first card. `verify-install` reclassifies any residual telegram-absence
verdict as WARN, never a failure. If a different row fails:
**"The self-check found something it does not like. The report names the
exact row — I will read it to you and we fix that one thing."**

**S7 — Machine profile.** `node pa/dist/bin/pa.js doctor` — expected: the
report includes a `coexistence` block listing every setting PA wrote into
your existing helpers (empty if none yet). A failed probe degrades to
`unknown`, never an error.

**S8 — First real run.** Pick one example skill (`pa list` shows them; all
examples are safe local ones):

```powershell
node pa/dist/bin/pa.js run <skill-name>
```

```bash
node pa/dist/bin/pa.js run <skill-name>
```

Expected: the run completes and a non-empty file appears under
`~/.pa/outbox/` with a modification time after the run started. If it
fails: **"The test run did not produce its output file. I will show you the
run log so we can see where it stopped."**

---

## 3. The capability ladder (what S4 does, in order)

1. **Discover.** Probe PATH for `claude`, `codex`, `opencode`, `devin`;
   probe the environment for provider keys by presence only (never printed).
2. **Ask.** For each found CLI: "you already use X — may the assistant
   connect to it?" Any conflict with an existing setting in your helper's
   configuration stops and asks; nothing is overwritten.
   - **Keys-only branch:** the user may have only an API key plus a
     provider address and no CLI installed. Then the installer picks a
     harness that accepts that key directly. The key determines the
     harness, so no CLI is needed first.
   - **Escape hatch:** the ask flow always ends with
     `something else? describe it` — the user describes their setup in
     their own words and the installer maps it to the nearest supported
     shape. The user's answer outranks every default.
3. **Configure.** Chosen CLIs are wired additively. Every edit is
   snapshotted first into `~/.pa/coexistence-registry.json`, is reversible
   with `pa coexistence restore`, and shows up in `pa doctor`'s
   coexistence block. Generated configuration resolves per-OS and contains
   no machine-specific absolute locations.
   - **Hooks (Claude Code only, separate yes).** After connecting it, the
     installer asks once: "may the assistant also notice when you are using
     claude, so they can work together?" Only a yes adds three small hook
     entries beside the user's own, never replacing them. A no adds
     nothing; to undo a yes, run `pa coexistence restore`.
4. **Preserve ask (once).** "Keep a copy of your assistant's own changes?"
   — yes turns on the git-workflow preserve path (§4).
5. **Degraded floor.** Zero workers connected: the install still completes
   and prints exactly `Your assistant runs but can't think yet` plus the
   hint to add one later and re-run `pa init --provision`. Delivery still
   works: notifications land as files under `~/.pa/outbox/` — no chat
   account required.

Optional disabled-by-default skills: personal-routine extracts (daily
briefing, watchdogs) ship under `examples/skills/` and stay off until the
user enables one explicitly.

## Multiple installs on one machine (profiles)

A machine can run more than one pa install side by side — for example a personal profile and a work profile with separate homes, workers and services. `pa profile create <name> --home <dir>` scaffolds a second `PA_HOME`, derives a free voice-inbox port, and registers it in the per-user machine index (`~/.pa-profiles.json`); `pa profile adopt <name>` names the existing install the same way. `pa profile list` shows every registered profile and marks the current `PA_HOME`.

Each profile gets its own supervisor artifacts — its own scheduled task name, crontab sentinel and (on macOS) launchd label — so their services coexist without collision. On macOS the voice-inbox AND the relay poller each run under per-user launchd agents (`pa svc start voice-inbox`, `pa svc start relay` — the relay starts only after its `relay.json` is copied from the provisioning bundle); `pa svc status` reports both supervisors. Secrets a supervised service needs live in `<PA_HOME>/service-env.sh` (mode 600, `export NAME=value` lines — a bare assignment never reaches the service). A profile can also pin per-worker env in `profile.cli_env`; `create` seeds `CLAUDE_CONFIG_DIR` there so the CLI's own state stays inside the profile wall.

Selected facts cross between profiles only through the explicit, one-way `pa profile sync-allowlist` / `export-allowlist` pair. Full reference: `docs/CONFIGURATION.md` § Profiles.

## 4. Keeping a copy of the assistant's changes

When the user says yes to the preserve ask, changes are preserved through
the git-workflow skills — never raw git — and are sent to the USER'S OWN
fork, opened as a pull request against the public repository. The main
branch is gated; contributions arrive as pull requests only. The ask-flow
text states this destination; nothing ever pushes directly.

## 5. Final acceptance checklist (the agent runs this itself)

1. `pa health` — every row OK or WARN (a missing `PA_OPERATOR_USER_ID` is a
   real FAIL, not a Telegram-absence WARN; `verify-install` counts residual
   telegram-absence verdicts as WARN).
2. The web inbox serves (`http://127.0.0.1:8787` answers, `--check` green)
   and one pairing completed: `pa pair` minted a code and the app exchanged
   it (a session exists in the ledger).
3. One example skill fired end-to-end: non-empty outbox file (or chat
   delivery if opted in).
3. One real worker reply, or the verbatim floor message
   `Your assistant runs but can't think yet`.
4. Pre-existing helper configurations are byte-identical to their
   snapshots except the registry's `addedKeys` — `pa coexistence list`
   shows every entry; `pa doctor` agrees.
5. Restore path proven once on a scratch install: `pa coexistence restore`
   returns the file byte-identical.
6. The user-facing report passes the jargon gate:
   `pa docs-lint --jargon <report-file>` prints `jargon findings: 0`.
7. Run `pa verify-install --json` — expected `"verdict": "PASS"`, with
   `"degradedFloor": true` allowed alongside PASS. A FAIL names the failing
   check in `checks[].id` with a plain-language `detail`. The skill probe is
   `--skill <name>`; it defaults to `reminders`, so copy one example pack
   first (`cp -r examples/skills/reminders ~/.pa/skills/`) when the install
   did not already place one.

## New-machine bootstrap — state that never syncs

Code syncs between machines (repos, public mirror); machine state does not, by
design. Every new machine must provision its own PA_HOME or the router and
hooks silently degrade. Pan-OS checklist (macOS, Windows, ubuntu):

1. `secrets.env` — per-machine, never in any tree. Required keys are in
   `examples/secrets.env.example`; copy the VALUES from an existing machine
   over SSH, never through a transcript. The one that fails silently:
   `TYPESAFE_API_KEY` — unset means every typed routing path fails open to the
   floor worker and the routing brain never classifies (2026-12-06 Mac
   incident: a week of turns all landed on one worker before anyone noticed).
2. Interpreter — macOS/ubuntu ship `python3` only; Windows registers
   `python` only. Fleet/bus hooks resolve at runtime through
   `$PYTHON` → `python3` → `python` (`pa-hook.sh`); anything still naming a
   bare interpreter is a stale artifact of the pre-SPEC-3.9 generator —
   regenerate or hand-fix it.
3. `config.yaml`, `model-prefs.json`, `model-capabilities.json` — each machine
   owns its own; differences are expected. Check the Model Settings page
   reflects the CLIs actually installed.
4. Verify the typed path end-to-end: `pa typesafe check` must answer (HTTP
   200), and after restarting the voice-inbox server the router shadow log
   (`model-router-shadow.jsonl`) must show classified lines (`tier` present),
   not `classify-failed`.

## Provision ladder

Agent-dev detail for §3's flow (implementation in `pa/src/lib/provision.ts`). All IO is injected (`ProvisionIo`), so the ladder is unit-testable headless; key collisions route into the ask stage from `KeyCollisionError` — never an overwrite. Generated config passes `assertNoOperatorPaths` (the A6 placeholder set, plus the real `~/.pa/operator-identifiers.txt` on re-gate — it reads the USER home, never PA_HOME). Scripted-drive gotcha (install trial 2026-09-18): the ask flow creates a fresh readline interface per question on shared stdin, so an all-at-once piped stdin is buffered by the first interface and every later ask starves (on Windows the ladder dies); `pa/scripts/install_trial.sh` paces one `no` per 0.4 s as the workaround. No headless provision path yet.

Provision also offers claude hooks (one ask); `applyAdditive` appends arrays (`priorArrayLength`) and each apply keeps its own undo snapshot.
