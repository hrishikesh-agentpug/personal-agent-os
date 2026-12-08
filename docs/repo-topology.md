> **Post-WP-12 note (2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. Sections describing bot setup, the bot process, the Task Scheduler task, `pa bot` verbs, TELEGRAM_* envs and the bot log describe FROZEN HISTORY only — the live operator surface is the voice-inbox pwa card + the `pa notify` outbox floor.

# Public/private repo topology — operational detail

Extracted from CLAUDE.md during a 2026-08-07 `/shorten-brain` pass. CLAUDE.md keeps the
compact rules; this file keeps the full mechanics, incident history, and gotchas. Read
this before touching git-public, push-public, the PII guard, the `exclusive_resource`
lock, or any dual-repo assumption. How publishing runs day to day — branches, records,
the `pa flow` verbs, the nightly and its supervision — is described in
[`release-flow.md`](release-flow.md).

## Git-workflow skill family — bot wiring

Bot wiring for the `commit`/`push`/`push-public`/`investigate-flagged`/`commit-and-push`
Telegram commands: `COMMIT_PATTERN`/`COMMIT_AND_PUSH_PATTERN`/`PUSH_PATTERN`/
`PUSH_PUBLIC_PATTERN`/`INVESTIGATE_FLAGGED_PATTERN` in `logic.ts`, dispatched via the
shared `dispatchGitWorkflowSkill()` helper in `main.ts`, registered in `commands.ts`'s
`BOT_COMMANDS`.

## Cross-skill mutual exclusion (2026-08-05)

`commit`, `push`, `push-public`, `investigate-flagged`, AND `update-brain` each declare
`exclusive_resource: git-workflow` in their frontmatter. `update-brain` is included
because it also git-commits its own brain files and runs on its own nightly cron,
independent of the other four. Leaving it out would have reopened exactly the race the
lock exists to prevent.

This is a `SkillFrontmatter` field (`pa/src/types.ts`) that `pa run`
(`pa/src/commands/run.ts`) enforces with an acquire/heartbeat/release wrap around the
skill's whole execution. The key is `skill-exclusive:<resource>`, and the wrap
heartbeats every 60s, so a long `push` run cannot be purged as stale past blackboard's
10-minute heartbeat window. The pattern mirrors `catchup.ts`'s own lock and is
allowlisted in `pa/tests/timer-inventory.test.ts`.

The lock stops two skill names from mutating the same working tree at once. Each name
runs as a separate OS process via `spawn('pa', ['run', ...])` and shares no in-process
state, so a scheduled `push-public` could otherwise collide with a manual `/commit`.

As of 2026-08-23 `pa public-sync` takes its own `skill-exclusive:git-public-workflow` lock so two direct invocations cannot interleave `checkout -f` / `clean -fdx` / tar-extraction against the derived `pa-public/` tree. The `push-public` skill still declares `exclusive_resource: git-workflow`, so the public mirror is still serialized behind private git work — splitting those two is [AI-148] and is not built.

The lock-wait budget is half the skill's own `timeout` (`lockWaitBudgetMs` in run.ts).
A blocked run therefore keeps half its budget for the actual work, however long it
waited. On timeout it returns a failed `CommandResult` through the normal
`handleSkillResult` path. With `alreadyAlertedPaSupport: true` it notifies the skill's
own Telegram topic, not a pa-alerts page.

**`commit-and-push` deliberately does NOT declare `exclusive_resource`**. It spawns
`update-brain`/`commit`/`push`/`push-public` as child `pa run` processes, and each
child acquires the lock itself. If the orchestrator also held it, its own child would
deadlock waiting on its parent.

**`loadSkill` (`pa/src/skills.ts`) builds `SkillFrontmatter` as an explicit whitelist,
not a spread of the parsed YAML.** A new frontmatter field is silently dropped unless
it is added to that literal by hand: nothing parses it and nothing errors. That gap
cost `exclusive_resource` its first implementation, because the field never reached the
code that reads it. Any new skill.md field needs adding in three places:
`SkillFrontmatter` (types.ts), `loadSkill`'s object literal (skills.ts), and the
frontmatter table in `docs/ARCHITECTURE.md`.

**The self-improver's two autonomous git paths take the same lock directly, not via
frontmatter**: `code-fixer.ts`'s `attemptCodeFix` commits only — it stopped pushing
2026-10-28 and it heartbeats — and it can hold the lock for 30+ minutes across the
coding worker and its verification gate. `self-improver.ts`'s `rollback()` reverts and
pushes with no heartbeat; its git sequence is normally seconds. Git's own
`.git/index.lock` is a second layer of defense against the residual stale-purge risk.

Deliberately not `exclusive_resource` on `self-improver`'s own skill.md: that would
hold the lock across the whole hour-long run, including `generateProposals()`'s LLM
calls. The coding worker's brief is hardened to never invoke a git-workflow skill of
its own while code-fixer holds the lock, because it would stall against its own parent.

## Windows console-window flash (2026-08-05)

Every Node `child_process.spawn` using `shell: true`, or spawning a real console app
(`powershell.exe`), needs `windowsHide: true`. Without it the spawn pops a visible
window on the desktop. The flag was missing almost everywhere when this was found;
`voice.ts` and `voice-worker-client.ts` already had it from the voice-transcription
work. It now sits in `worker-exec.ts` (the worker CLI spawn behind every skill and
chat dispatch), `workers.ts` (health checks), `run.ts` (`cmd:`-based skill spawn), and
`main.ts`'s three spawns (`dispatchGitWorkflowSkill`, the chat-dispatch `pa run`, the
OAuth code-exchange Python call). A new spawn call needs `windowsHide: true` too,
unless it is deliberately interactive: `approve.ts`'s editor-open spawn uses
`stdio: 'inherit'` and is meant to be seen.

## HISTORICAL — shared-worktree git-public topology (retired 2026-08-06)

Before that date, `.git-public` was a second git-dir pointed at THIS SAME physical
directory with `--git-dir` and `--work-tree`. A branch checkout on either repo could
silently destroy or corrupt files the other repo needed, and it did so twice. On
2026-07-21 `push-public` left `.git-public` on a stale feature branch. On 2026-08-05 a
manual `git-public.ps1 checkout main` fix ran without first confirming the private
repo's working tree was clean, and git physically deleted dozens of files.

Private `HEAD` still held them all, so nothing was lost for good. The fix is structural
rather than procedural: the public mirror now lives at its own nested-but-independent
directory (`pa-public/`, own `.git/`), so a checkout there can never touch anything
here again. The full design-and-migration record lives in the private planning archive
dated 2026-08-05. This entry stays as history so nobody re-diagnoses the same incident
class from scratch.

## Dependabot configuration (2026-08-17)

Both repos (the private repository and the public pa-framework mirror) track `.github/dependabot.yml` for automated dependency updates. The file is configured for:
- npm ecosystems: `pa/` and `projects/telegram-bot/`
- pip ecosystem: `pa/scripts/` (requirements.txt)
- GitHub Actions: `.github/workflows/`
- Monthly schedule, minor+patch grouped, majors separate, no automerge

The public mirror receives the file via the `.github/` allowlist entry in `.gitignore-public` (line 9). Dependabot opens separate PRs for each ecosystem and major/minor/patch grouping.

## 2026-07-21 public history rewrite — PII lives in PATHS, not just contents

The mirror's entire 46-commit history was rewritten with `git-filter-repo` and
force-pushed, so every pre-rewrite public SHA cited in older `plans/` docs now dangles
(marked legacy in place; private SHAs are unaffected). Three PII items had been public
since the 2026-05-22 initial release; one was a FILENAME — a script under
`projects/daily-mail-brief/scripts/` was named after the user's bank while its contents
were entirely generic (now `download_statement_attachment.py`). It passed every
pre-push guard layer and the 2026-06-24 full-tree audit because content scanners read
file CONTENTS and never look at PATHS. Any future scan must check the tracked-path list
as well — and must not quote the offending name, which is why this entry describes it
instead. Full record: the private planning archive (dated 2026-07-21).

## Reference facts (short, kept for completeness)

-   **Two repos.** The framework repo (this checkout) holds the reusable substrate and is
    the only thing published. The profile data repo, set by `profile.data_repo` or
    `PA_PROFILE_ROOT`, holds one deployment's private data, brain files and plan records.
    `pa doctor` prints `roots: ... mode=single` or `mode=two-root`.
-   **Private counterparts.** The private counterpart of `<framework>/X` is
    `<profile>/X`; plan records live at `<profile>/plans/<date>-<topic>[-briefs]/`. In
    single mode the profile root is the framework checkout, whose `plans/` git ignores
    (only `plans/README.md` is tracked). Convention: [placement.md](placement.md).
-   **Retired mirror tooling.** The copy-and-filter public mirror (`pa-public/`,
    `pa public-sync`, the generated whitelist boundary, `git-public` wrappers) is
    historical: it remains in code but is not the publish path. The sections above
    describe it as it was.
-   **Historical, mirror-era wording below.** The next two bullets describe the guard
    layers as built for the mirror push path; read them for layer coverage, not topology.
-   **Pre-push PII guard** — gates the PUBLIC mirror ONLY. The private repo's own
    `.git/hooks/pre-push` is a git-LFS stub (verified 2026-09-18), so an ordinary
    `/push` to `origin/main` runs NO PII check; the guard and its CI backstop exist
    only on the push-public path.
    -   The guard is `pa/scripts/git-hooks/pre-push-pii-guard`, installed at
        `pa-public/.git/hooks/pre-push` as a COPY, not a link — re-run
        `python pa/scripts/install_git_hooks.py` after any source edit, because a
        symlink would silently desync on re-clone.
    -   Read `pa/scripts/git-hooks/README.md` in full before touching the hook, its
        tripwires or its test suite. It is the maintained source of truth for layer
        coverage, the agy invocation shape, the fail-closed(push)/fail-open(`--full`)
        policy split, the new-branch merge-base fix (2026-07-23), the CI server-side
        backstop, and every do-not-regress reliability invariant (encoding,
        tree-kill, word-boundary matching).
-   **Separation-checker layer (AI-264 Wave A, 2026-09-17)**: an independent audit
    engine, `pa/scripts/public_separation_check.py`, with modes `contents`, `paths`
    and `history`. It backs the guard on the push path.
    -   Each push re-scans the touched-path set with a dedicated operator-identifier
        pattern file, separate from the content-PII tripwires. The two private
        pattern files are unioned by tools and never combined. The checker itself
        never suppresses a match, and a checker execution failure blocks the push
        fail-closed.
    -   A MISSING patterns file is the one fail-open case: layer-not-configured, the
        same convention as layer 2's tripwire loader. CI and fresh clones have no
        operator identifier file, and blocking would wedge every push. The case prints
        a loud banner, never a clean verdict.
    -   The checker has no ignore sentinel and scans committed blobs only, never the
        working tree. Its contents gate therefore fails on dummy fixture identifiers
        in committed tests — use shapes no pattern matches. It goes green only after
        the cleanup commit lands.
    -   Full-history blob and message scanning deliberately does NOT ride the push,
        for cost. It rides the weekly `pii-audit` skill's `--mode history` run.
    -   The wave verdict records two known gaps. The audit engine is stricter about
        pattern-file formatting than the guard's own loader, and identifier-shape
        patterns rather than pinned real values flood synthetic test data. The Wave C
        pattern refinement owns both.
    -   **DO NOT TRUST THE GUARD ALONE**: it is a local hook, and an uninstalled,
        stale or bypassed hook leaves zero coverage, which is why the CI backstop
        exists independently. A layer-3 (agy) infra failure blocks the push by design,
        unless a fresh hash-pinned review record covers the exact added lines. That
        record comes from `--record-review` after push-public's step 3 review, carries
        a 10-minute TTL, and persists in the deployment's private review log; layers
        0-2 and `--full` never consult records, and the record waives nothing
        regex-shaped.
    -   The sanctioned bypass is `PA_SKIP_PII_GUARD=1 git-public push origin main`,
        logged to the deployment's private bypass-audit log, never silent.
-   **OAuth boundary**: generic bridge-page assets, `/auth` handling, auth-session
    schema, and resume-framework plumbing belong in the public mirror;
    deployment-specific secrets, tokens, and the action-registry hook stay private under
    `~/.pa/`.
