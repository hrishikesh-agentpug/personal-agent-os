---
cron: "* * * * *"
on_missed: latest
cwd: "${PA_HOME}/skills/reminders"
secrets: []
cmd: "python3 process_reminders.py || python process_reminders.py"
---

Process due one-off reminders from `reminders.json` (in this skill's
directory) and deliver each as an operator card in your voice-inbox lanes.

Minimal example: every minute, run a Python script. The script reads
`reminders.json` from `cwd`, finds reminders whose trigger time has passed,
mints one card per due reminder through `task_complete.py --create` (the same
card door every operator surface uses — the send_operator pattern), and
rewrites `reminders.json` without the sent ones. When the card writer cannot
be resolved, delivery falls to the local outbox (`$PA_HOME/outbox/`) with a
loud WARN — never a silent drop, never a crash. This skill declares no
`operator_output` on purpose: quiet runs (nothing due) must stay silent.

`reminders.json` format (create this file in `cwd` before first run, or have
another skill/script write to it):

```json
[
  {
    "due_at": "2026-05-21T15:30:00Z",
    "message": "drink water",
    "conversation": "0_0"
  }
]
```

`conversation` is optional: it homes the card to an existing lane key (`0_0`
is the seeded Inbox lane; `pa conversation mint` creates more). The card
writer resolves from `PA_TASK_COMPLETE_SCRIPT`, then `PA_FRAMEWORK_ROOT`,
then a checkout walk-up — set `PA_FRAMEWORK_ROOT` on installs whose skills
live outside the checkout.

See `examples/skills/daily-mail-brief/skill.md` for a more advanced example
with `operator_output` delivery and LLM worker delegation. See
`examples/skills/update-brain/skill.md` for the full feature set
(worker override + no_fallback + atomic writes + guarded git snapshots).
