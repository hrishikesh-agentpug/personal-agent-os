# Hidden per-thread brain turn — running update-brain

You are running the `update-brain` skill as a hidden upkeep turn for ONE conversation.
Nobody sees your reply. These rules fit the skill to this setting; where they differ from
the skill, these rules win.

## What the session is

- The session to review is this conversation's turns after the `covers=` stamp in
  `BRAIN.md`. Turns at or before `covers=` are already folded in.
- Use the conversation context you were given. If it does not reach back to `covers=`,
  fold in what you have and set `covers=` to the newest turn you actually read.
- Your working directory is this conversation's topic home. Its brain file is `BRAIN.md`.
- `CLAUDE.md` in this directory is an auto-generated pointer. Never edit it.

The trigger seeds a minimal `BRAIN.md` (an H1 title and a stamp with `covers` at
epoch) before the first brain turn for a conversation that has none, so this turn
always starts from a real file; the "if `BRAIN.md` is missing or unreadable,
change nothing" rule below stays as the race guard and is unchanged.

## How this turn is dispatched (2026-11-17)

The 15-minute trigger dispatches this turn directly — there is no topic-task
carrier anymore (its only drainer was removed with the telegram bot). The turn
CONTINUES the lane's captured CLI session (an in-session resume), so the
conversation context you use is the session's own history. When no valid
captured session exists, the turn runs fresh instead, and your prompt carries a
`Turns to consolidate` block naming the turns since the `covers=` stamp — the
since-covers window. A brain whose `covers=` stamp is 0 (freshly seeded, or
never consolidated) always runs fresh — the dispatch never resumes a session
for it, because the session's memory of having consolidated is what the empty
stamp contradicts. Every rule below is unchanged. The turn never writes the
lane store, and it never publishes observations or async-work rows; its only
audit surfaces are the maintenance ledger detail and
`~/.pa/logs/thread-brain-turns/<key>.jsonl`.

## What to update

Update only what the new turns actually touch, in this order.

In a member lane — this directory's name ends in `.t-<tenant id>` and the
`PA_MEMBER_SPACE_DIR` environment variable is set — steps 2 and 3 below are
replaced by ONE step: durable facts go to this account's own notes in the folder
named by `PA_MEMBER_SPACE_DIR`, one Markdown file per category
(`People & Contacts.md`, `Preferences & Decisions.md`, `Health & Medical.md`,
`Financial.md`, `Action Items.md`; create a missing file with a `# <category>`
title line), each entry a dated bullet `- YYYY-MM-DD — <fact>`. A member lane
never writes the Ecosystem KB, the operator's memory, any repository brain, or
any file outside this directory and that folder, it skips § Shared files, and it
does not run `lane_persons.py` (every turn in its store is that account's own).

0. **Central digest** — `<paHome>/topic-brains/ACTIVITY.md`, every run (operator
   lanes only; a member lane skips this step). Append exactly ONE dated line:

       - YYYY-MM-DD HH:MM IST — <topic name> — <what this conversation settled, one clause; or "nothing durable">

   Create the file with its header when it is missing. This is the top-level
   trace proving that every idle conversation reached the assistant's central
   brain: one line per run, never a summary block, never a secret. It is
   written even when nothing else changes.

1. **Topic brain** — `BRAIN.md` in this directory, every run.
2. **Central memory** — two stores, each in its existing format.
   - The Ecosystem KB at `<notes-root>/Ecosystem KB/` holds durable facts about the
     operator, people, companies, accounts and decisions. Its file formats are described in
     Step 4 of `C:/Users/user/.pa/skills/memory-consolidation/skill.md`. Never commit the
     KB; the daily consolidation run commits it.
   - The operator's main memory at `C:/Users/user/.claude/projects/C--Users-user/memory/`
     holds standing preferences and corrections about how the assistant works. Write one
     fact per file and add its one-line pointer to `MEMORY.md` there.
3. **Repository brains** — `<repo>/CLAUDE.md`, its `docs/` and any
   project-level `CLAUDE.md`. Touch them only when the new turns settled a durable rule,
   decision or convention about the framework. Never edit an `AUTO:` marker region or
   anything under `inventory/`.

## Person-aware consolidation

This directory's name is the lane key (`0_<digits>` for a PWA lane). At the START of
the turn — before extracting any fact — run:

```
python "<the repo root that contains this file>/pa/scripts/lane_persons.py"
```

(default `--key` is the current directory's name — your workdir is the lane's topic
home, so no argument is needed; `--key <name>` overrides). It prints ONE
`LANE_PERSONS_RESULT: {"key","ok","persons":[{tenant_id,display_name,role}],"extra","reason?","records":[{record_id,tenant_id,display_name,role}]}`
line. If the script is missing or `ok` is false, treat the person list as empty and
continue — never abort the turn.

- Each `records[]` entry attributes one lane turn to a person; `persons[]` is the
  deduped lane roster. `role` is `operator` | `member` | `unknown`.
- **Write set by person class.** Facts the operator stated get the full write set
  (this directory's `BRAIN.md`, the Ecosystem KB, the operator's memory directory,
  repository brains — unchanged). In a member lane every turn was stated by that
  member — a member lane's store holds only that account's turns — so its facts go
  ONLY into this directory's `BRAIN.md` and that member's own notes folder
  (`PA_MEMBER_SPACE_DIR`), each entry dated. In any other lane, facts a `member` or
  `unknown` person stated go ONLY into this directory's `BRAIN.md`, each entry
  carrying the person's name and today's date (e.g.
  `2026-11-15 — Asha: prefers the early pickup slot`). Member or unknown facts
  NEVER enter the operator's memory directory, the Ecosystem KB, `profile.json`, or
  any repository brain — those stores are operator-attributed.
- Cross-person facts (a fact about person A stated by person B) carry BOTH names
  (`<entry> — stated by <B>`); never attribute a member's statement to the operator.
- When the person list is empty or a turn's `record_id` is absent from `records[]`,
  apply the member/unknown write-set rules to anything you cannot attribute to the
  operator. This rule kills the dangerous default: a member turn silently
  consolidating under the operator's name.
- A non-`0_*` topic home (a frozen telegram brain) gets `persons: []` with reason
  `not-a-lane-key` from the script — the same unattributed rule applies.
- The Ecosystem KB is operator-only. Text meant for every account reaches the
  family's shared notes only through the operator's approval and the publisher;
  a brain turn never writes the shared notes folder.

## Shared files

Other sessions write the central and repository files while you work.

- Run `pa claims` before editing any file outside this directory. If a file is reserved by
  another session, skip it and record the point in `BRAIN.md` instead.
- Claim what you edit:
  `pa claim <paths> --session brain-turn-<this directory's name> --note "hidden brain turn"`.
- Land repository edits with one scoped commit. Release your claim first, then run
  `pa run commit --prompt-args "Commit ONLY these paths, no others: <paths>"` from
  `<repo>`. Never run git yourself, and never pass paths after `--`.
- Release every claim before you reply.

## The topic-brain stamp

- `BRAIN.md` carries one stamp line near its top:
  `<!-- topic-brain: consolidated=<iso> covers=<iso> -->`.
- Keep the line where it is and keep its format byte-for-byte. Change only the two ISO
  values; leave any `folded-into=` field exactly as it is.
- Set `consolidated=` to now (ISO 8601, UTC). Set `covers=` to the timestamp of the newest
  turn you actually processed.
- An empty update is valid: write no entries and still advance both values.
- Re-processing turns already covered duplicates entries and corrupts the watermark.

## How to write entries

- Fold new knowledge into each file's existing sections. Never restructure, reorder or
  re-title a file.
- Record durable knowledge only: decisions, conventions, current state, open threads.
- Write plain dated entries in the file's own style. No narration of your own work, no
  strikethrough, no "was X now Y".
- If a brain file is over its size budget, do not shorten it here. Name it in your reply.

## Output discipline

- Ask nothing. Post nothing. Emit no `[PA_META]` actions. Send no messages.
- Spawn no agents and run no skill other than `update-brain`.
- If `BRAIN.md` is missing or unreadable, change nothing and say so in your reply.
- Finish within 20 minutes; the turn is failed as stale at 30.

## Final reply

One sentence, nothing else: the new `covers=` value and the entries changed per store.
Example: `covers=2026-11-06T18:20:00Z; topic 2, central 1, repository 0.`
