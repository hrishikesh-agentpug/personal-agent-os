---
name: push
description: Run the pa `push` skill (build+test gate, then push to origin/main, then wait on CI). Thin delegation — use whenever asked to push. NEVER run git push directly.
---

# /push — thin wrapper over the pa `push` skill

You are NOT implementing push logic. The single source of truth is
`~/.pa/skills/push/skill.md`, invoked through pa's runner.

1. Run `pa run push` from the repo root. This is a LONG operation — full
   build + both test suites + push + CI wait (many minutes). Let it run.
2. Relay its outcome verbatim, including gate failures — a red gate means
   report, not retry, unless the operator says so.
3. If `pa run` itself is unavailable, STOP and tell the operator. Do not
   fall back to raw `git push` (repo rule; also bypasses the `@build`
   reservation and the PII guard chain).
