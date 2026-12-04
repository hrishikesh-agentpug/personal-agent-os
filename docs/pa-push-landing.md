# pa push landing gate (extracted from pa/CLAUDE.md 2026-11-27)

Full wording of the push-landing bullet whose rule headline stays in `pa/CLAUDE.md`.
Read this before touching `handleSkillResult`, the push skill or landing gates.

## § push-landing — pa run push success requires the landing (2026-11-23)

- **Push landing gate (`commands/run.ts`, 2026-11-23 incident meta 20261123-033903-f87144)**: `pa run push` success requires the landing — in `handleSkillResult`'s honest-failure chain (after strict_output, before COMMIT-DEFERRED), a `push`-named skill with `result.success === true` runs `verifyPushLandingDetail` (`rev-parse HEAD` + `ls-remote origin refs/heads/main`, 30 s each, sync) and downgrades `not-landed`/`unverifiable` to the honest failure, exitCode kept as-is. Name-keyed `PUSH_LANDING_SKILL = 'push'`, EXACT equality only — `push-public` (different remote) and every other skill stay byte-identical; `landed` covers nothing-to-push (equal tips). Repo root: `PA_RUN_PUSH_LANDING_REPO` (test seam + ops override) → skill frontmatter `cwd` → `repoRootFromModule(__filename)`. Pinned: `tests/run-push-landing.test.ts`.
