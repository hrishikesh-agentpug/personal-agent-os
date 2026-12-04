> **Post-WP-12 note (2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. Sections describing bot setup, the bot process, the Task Scheduler task, `pa bot` verbs, TELEGRAM_* envs and the bot log describe FROZEN HISTORY only — the live operator surface is the voice-inbox pwa card + the `pa notify` outbox floor.

# Public/private repo topology — operational detail

Extracted from CLAUDE.md during a 2026-08-07 `/shorten-brain` pass. CLAUDE.md keeps the
compact rules; this file keeps the full mechanics, incident history, and gotchas. Read
this before touching git-public, push-public, the PII guard, the `exclusive_resource`
lock, or any dual-repo assumption.

## Git-workflow skill family — bot wiring

Bot wiring for the `commit`/`push`/`push-public`/`investigate-flagged`/`commit-and-push`
Telegram commands: `COMMIT_PATTERN`/`COMMIT_AND_PUSH_PATTERN`/`PUSH_PATTERN`/
`PUSH_PUBLIC_PATTERN`/`INVESTIGATE_FLAGGED_PATTERN` in `logic.ts`, dispatched via the
shared `dispatchGitWorkflowSkill()` helper in `main.ts`, registered in `commands.ts`'s
`BOT_COMMANDS`.

## Cross-skill mutual exclusion (2026-08-05)

`commit`, `push`, `push-public`, `investigate-flagged`, AND `update-brain` each declare
`exclusive_resource: git-workflow` in their frontmatter — `update-brain` is included
because it also git-commits (its own documented "pre-update snapshot" / "commit pending
brain-file changes" behavior) and runs on its own nightly cron independent of the other
four, so leaving it out would have reopened exactly the race the lock exists to prevent.
This is a new `SkillFrontmatter` field (`pa/src/types.ts`) that `pa run`
(`pa/src/commands/run.ts`) enforces via a `blackboard.acquireLock`/`updateHeartbeat`/
`releaseLock` wrap around the skill's whole execution, keyed `skill-exclusive:<resource>`
and heartbeated every 60s (mirrors `catchup.ts`'s own lock pattern; allowlisted in
`pa/tests/timer-inventory.test.ts`) so a long `push`/`push-public` run doesn't get purged
as stale past blackboard's 10-minute heartbeat window. Prevents two different skill names
— each spawned as a separate OS process via `spawn('pa', ['run', ...])`, sharing no
in-process state — from mutating the same working tree concurrently (e.g. a scheduled
`push-public` colliding with a manual `/commit`).

As of 2026-08-23 `pa public-sync` takes its own `skill-exclusive:git-public-workflow` lock so two direct invocations cannot interleave `checkout -f` / `clean -fdx` / tar-extraction against the derived `pa-public/` tree. The `push-public` skill still declares `exclusive_resource: git-workflow`, so the public mirror is still serialized behind private git work — splitting those two is [AI-148] and is not built.

Lock-wait budget is half the skill's own `timeout` (`lockWaitBudgetMs` in run.ts), so a
blocked run always keeps half its budget for the actual work no matter how long it
waited; on timeout it returns a failed `CommandResult` routed through the normal
`handleSkillResult` path (`alreadyAlertedPaSupport: true`, so it notifies the skill's own
Telegram topic, not a pa-alerts page).

**`commit-and-push` deliberately does NOT declare `exclusive_resource`** — it spawns
`update-brain`/`commit`/`push`/`push-public` as child `pa run` processes that each
acquire the lock themselves; if the orchestrator also held it, its own child would
deadlock waiting on its parent.

**`loadSkill` (`pa/src/skills.ts`) builds `SkillFrontmatter` as an explicit whitelist,
not a spread of the parsed YAML** — a new frontmatter field is silently dropped (parsed
by no one, no error) unless it's added to that literal by hand; caught this exact gap
for `exclusive_resource` itself during implementation (the lock never activated because
the field never reached the code that reads it). Any new skill.md field needs adding in
three places: `SkillFrontmatter` (types.ts), `loadSkill`'s object literal (skills.ts),
and the frontmatter table in `docs/ARCHITECTURE.md`.

**The self-improver's two autonomous git paths take the same lock directly, not via
frontmatter**: `code-fixer.ts`'s `attemptCodeFix` (commit only — it stopped pushing
2026-10-28, heartbeated — can hold
the lock ~30+ min across the coding worker + verification gate) and
`self-improver.ts`'s `rollback()` (git-revert/push, no heartbeat — its git sequence is
normally seconds, and git's own `.git/index.lock` is a second layer of defense against
the residual stale-purge risk). Deliberately not `exclusive_resource` on
`self-improver`'s own skill.md — that would hold the lock across the whole hour-long run
including `generateProposals()`'s LLM calls. The coding worker's brief is hardened to
never invoke a git-workflow skill of its own while code-fixer holds the lock (it would
stall against its own parent).

## Windows console-window flash (2026-08-05)

Every Node `child_process.spawn` using `shell: true`, or spawning a real console app
(`powershell.exe`), needs `windowsHide: true` or it pops a visible window on the desktop
— this was silently missing everywhere except the two spots `voice.ts`/
`voice-worker-client.ts` already got it right during the voice-transcription work. Fixed
in `worker-exec.ts` (the actual worker CLI spawn — every skill/chat dispatch),
`workers.ts` (health checks), `run.ts` (`cmd:`-based skill spawn), and `main.ts`'s three spawns
(`dispatchGitWorkflowSkill`, the chat-dispatch `pa run`, the OAuth code-exchange Python
call). Any NEW spawn call in this codebase needs `windowsHide: true` too unless it's
deliberately interactive/foreground (the one exception: `approve.ts`'s editor-open
spawn, `stdio: 'inherit'`, meant to be seen).

## HISTORICAL — shared-worktree git-public topology (retired 2026-08-06)

Before that date, `.git-public` was a second git-dir pointed with
`--git-dir`/`--work-tree` at THIS SAME physical directory — a branch checkout on either
repo could silently destroy or corrupt files the other repo needed, and this happened
twice (2026-07-21, 2026-08-05): `push-public` left `.git-public` on a stale feature
branch, and a manual `git-public.ps1 checkout main` fix — without first confirming the
private repo's working tree was clean — caused git to physically delete dozens of files
(recovered only because private `HEAD` still had them all). Root-caused and fixed
structurally, not just procedurally: the public mirror now lives at its own
nested-but-independent directory (`pa-public/`, own `.git/`), so a checkout there can
never touch anything here again — the full design-and-migration record lives in the
private planning archive (dated 2026-08-05). This entry stays as history so nobody
re-diagnoses the same incident class from scratch.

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
-   **Pre-push PII guard** (gates the PUBLIC mirror ONLY — verified 2026-09-18: the
    private repo's own `.git/hooks/pre-push` is a git-LFS stub, so ordinary `/push` to
    `origin/main` runs NO PII check; the guard + CI backstop exist only on the
    push-public path): `pa/scripts/git-hooks/pre-push-pii-guard`, installed at
    `pa-public/.git/hooks/pre-push` (a COPY, not a link — re-run
    `python pa/scripts/install_git_hooks.py` after any source edit; copy-only since
    2026-08-06, the public mirror is a genuinely separate repo with its own clone
    lifecycle now, so a symlink would silently desync on re-clone). Read
    `pa/scripts/git-hooks/README.md` in full before touching the hook, tripwires, or its
    test suite — it is the maintained source of truth for layer coverage, the agy
    invocation shape, the fail-closed(push)/fail-open(`--full`) policy split, the
    new-branch merge-base fix (2026-07-23), the CI server-side backstop, and every
    do-not-regress reliability invariant (encoding, tree-kill, word-boundary matching).
-   **Separation-checker layer (AI-264 Wave A, 2026-09-17)**: an independent audit
    engine (`pa/scripts/public_separation_check.py`, modes `contents|paths|history`)
    now backs the guard: the push path re-scans the touched-path set with a dedicated
    operator-identifier pattern file (separate from the content-PII tripwires — the
    two private pattern files are unioned by tools, never combined), the checker itself
    never suppresses a match, and a checker execution failure blocks the push fail-closed.
    A MISSING patterns file is the one fail-open case: layer-not-configured (same
    convention as layer 2's tripwire loader — CI and fresh clones have no operator
    identifier file; blocking would wedge every push), printed as a loud banner, never
    a clean verdict.
    The checker has no ignore sentinel and scans committed blobs only, never the
    working tree, so its contents gate fails on dummy fixture identifiers in
    committed tests (use shapes no pattern matches); it goes green only after
    the cleanup commit lands.
    Full-history blob/message scanning deliberately does NOT ride the push (cost) — it
    rides the weekly `pii-audit` skill's `--mode history` run. Known gaps recorded in
    the wave verdict: the audit engine is stricter about pattern-file formatting than
    the guard's own loader, and identifier-shape patterns (rather than pinned real
    values) flood synthetic test data — the Wave C pattern refinement owns both.
    Headline facts worth knowing unprompted: DO NOT TRUST THE GUARD ALONE (it's a local
    hook — uninstalled, stale, or bypassed leaves zero coverage, which is why the CI
    backstop exists independently); a layer-3 (agy) infra failure now blocks the push by
    design, not waves it through — UNLESS a fresh hash-pinned review record covers the
    exact added lines (2026-08-13, AI-117 consolidation: `--record-review` after
    push-public's Step 3 review, 10-minute TTL, persisted in the deployment's private
    review log; layers 0-2 and `--full` never consult records, and the record waives
    nothing regex-shaped);
    the sanctioned bypass is
    `PA_SKIP_PII_GUARD=1 git-public push origin main`, logged to the deployment's
    private bypass-audit log, never silent.
-   **OAuth boundary**: generic bridge-page assets, `/auth` handling, auth-session
    schema, and resume-framework plumbing belong in the public mirror;
    deployment-specific secrets, tokens, and the action-registry hook stay private under
    `~/.pa/`.
