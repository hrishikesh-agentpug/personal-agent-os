---
name: push
description: Publish this machine's branch to the public merge branch through the flow (pa run push). The nightly release moves main.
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
