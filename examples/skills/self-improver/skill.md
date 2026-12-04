---
name: self-improver
description: Nightly self-improvement loop — analyzes run logs, failures and the alert census, proposes and floor-gated-applies fixes, audited and rollback-able
cron: "20 22 * * *"
on_missed: latest
cwd: "${PA_FRAMEWORK_ROOT}/pa"
cmd: "node dist/src/self-improver.js"
timeout: 3600
critical: true
run_when: idle
holds:
  - "skill files the self-improver fixes (~/.pa/skills/*/skill.md)"
  - "repo files named by a code-fix proposal (its worker's edits are published as awareness)"
trigger_description: >-
  Scheduled nightly. Also trigger manually via pa run self-improver after
  changes to skill definitions or repeated failures you want analyzed.
---

## How it works

The self-improvement loop analyzes framework behavior and applies fixes automatically:

1. **Conversation-pattern analysis** — reads `~/.pa/conversation-history.jsonl` to extract patterns from past turns
2. **Failure analysis** — runs `analyzer.ts`/`failure-analyzer.ts`/``feedback-analyzer.ts` against logs to produce `DraftProposal` objects
3. **Alert-census routing** — the 7-day alert census feeds deterministic proposals (defect fixes, human-gated alerts, repeat-unchanged hygiene); a second, id-free 24h detector pass finds recurring failure families and routes them report-only, filing a backlog item to the operator after two unfixed nights unless the family is explicitly allowlisted for auto-apply
4. **Drafting** — `drafts.ts` consolidates findings into concrete change proposals with diff and validation detail
5. **Floor-gated application** — `validator.ts` checks each proposal against safety floors:
   - **Validation floor** — every applied change must pass its validation gate (fix/new-skill failing validation stays `pending`, never deploys broken)
   - **Protected-skills floor** — changes to git-workflow skills (commit, push, push-public, investigate-flagged) require explicit approval
   - **Critical-change flagging** — `isCriticalChange`/`hasRealSideEffects` proposals are recorded with risk flags rather than blocked
6. **Commit** — one pathspec commit per applied fix (rolled back via `git revert` if needed), only when `pa git-guard` allows it: inside a git work tree AND `git_workflow: { enabled: true }` in `~/.pa/config.yaml`. With the run-only default (`enabled: false`, what `pa init` scaffolds), the code-fix lane skips entirely — analysis and skill-draft proposals still run.
7. **Audit trail** — every terminal decision logged to `~/.pa/self-improver-audit.jsonl` (diff, validation, run-stats)
8. **Evaluation** — `pa improvements [--since N]` recomputes before/after state from the audit trail
9. **Nightly review** — when the night's run has decisions worth your input, the loop opens one app conversation in the morning: a summary card of what happened overnight plus one question per item, each preselected "Later". Decide in the app, in chat, or from the command line; anything left on Later comes back the next night.

The two safety floors (validation and protected-skills gates) are product features — they ensure autonomous changes are safe and reversible. Run `pa improvements` to see the audit trail and assess impact.

This example skill is for demonstration — it runs at 22:20 UTC, distinct from any private deployment's schedule.

## When it runs

The skill declares `run_when: idle`. `pa catchup` starts it once you have been idle for 30 minutes
(no chat or app turn, no agent-session activity, no keyboard or mouse input), or anyway 6 hours
after it fell due. Tune both in the `idle:` block of `~/.pa/config.yaml`; `docs/idle-gate.md`
explains the gate.
