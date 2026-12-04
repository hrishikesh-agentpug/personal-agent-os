---
name: commit
description: Run the pa `commit` skill (git-workflow family) to commit pending changes in this repo. Thin delegation — use whenever asked to commit, save, or record changes. NEVER run git commit directly.
---

# /commit — thin wrapper over the pa `commit` skill

You are NOT implementing commit logic. The single source of truth is
`~/.pa/skills/commit/skill.md`, invoked through pa's runner.

1. Run `pa run commit` from the repo root (`<repo>`). Give it
   time — it acquires the `git-workflow` lock and may wait on another holder.
2. Relay its outcome verbatim (committed files + hash, or deferrals with
   reasons — a file under another session's active `pa claim` is deferred
   by design, and the deterministic `pa git-guard` claim gate (AI-243)
   refuses commit targets under foreign active reservations; neither is
   an error).
3. If `pa run` itself is unavailable or fails to start, STOP and tell the
   operator. Do not fall back to raw `git commit` — the repo forbids it
   (CLAUDE.md "Public/private repo topology"); a raw commit sits outside
   the lock and the skill's eligibility checks.

## Scoped runs — when the caller names files (mandatory, 2026-08-28)

If the request names a specific set of files (a wave's file list, "commit only
these"), the scope MUST be binding. Two mechanisms, both required:

1. **The list must reach the prompt — both invocation forms now bind.** Since
   AI-187 (2026-09-03) the runner bridges `--` args into the skill's
   "Operator arguments" block for LLM skills, so
   `pa run commit -- <file1> <file2> ...` binds the allowlist too. Before that
   fix the `--` paths rode the worker CLI inert (AI-148 D-c) and the skill's
   survey-everything fallback swept 13 dirty paths past a 9-path allowlist
   (2026-09-02 AI-185 wave). `--prompt-args "<text>"` remains the form for
   free-text scoping; `--` is the form for bare path lists. Either way,
   mechanism 2 below is still how the outcome gets verified.
Use the `--prompt-args` form for the normal PowerShell `pa` command: `pa run commit --prompt-args "Commit ONLY these paths: <path1>, <path2>. Subject: <subject>."` — this uses the LLM scope contract.

    Use the deterministic fast-path only as an explicit direct-node command from the repo root: `node pa/dist/bin/pa.js run commit -- --message "<subject>" <path1> <path2> ...`.

    A bare `pa run commit -- ...` is unsafe through PowerShell's npm shim because it loses the separator; do not describe a second `--` workaround.
2. **Verify the outcome deterministically.** Before invoking, record
   `git rev-parse HEAD`. After it completes, run
   `python pa/scripts/verify_commit_scope.py --base <that-sha> -- <file1> <file2> ...`
   (or `--allowlist-file <path>`). Exit 0 = every commit in range touched only
   allowlisted paths; exit 1 prints each violating path + the commit that staged it.
   **On violation, first rule out foreign interleaving** — concurrent sessions
   commit into the same range while the skill runs; match each offending commit's
   subject against the skill's Telegram report (its OWN commits are listed there),
   and re-verify with `--base <parent-of-first-own-commit>` so only this run's
   commits are in range. Only an OWN commit touching an unlisted path is a sweep.
   On a confirmed sweep, report the violations verbatim to the operator and STOP — do not
   attempt to un-commit or "fix" history yourself (other sessions' work may ride
   those commits; splitting is an operator decision).

Never "help" by staging extra files, editing the commit message the skill
produced, or re-running with different flags unless the operator asks.
