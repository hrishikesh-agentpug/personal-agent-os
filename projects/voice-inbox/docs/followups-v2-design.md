# Follow-ups v2 — After this / Redirect / Ask while work is running

Status: **IMPLEMENTED (revision 6), shell v231.** Always on; the switch was retired 2026-12-01. See §15 for how the build differs from the plan below. Contract: `CONTRACTS.md` "Follow-ups v2".
Scope: voice-inbox PWA conversations on the unified lane engine. Telegram is unchanged. Shared pa-core changes are additive.
Visual mock-up: `projects/voice-inbox/docs/followups-v2-mockup.html` (open in a browser).

Revision log
- r1: initial proposal.
- r2:
  - routing brain classifies;
  - continue the last known thread only;
  - queued messages join the redirect turn;
  - Ask on all CLIs, shown in the work log.
- r3:
  - Redirect always resumes the same thread — no `steer_resume` flag.
  - Only **the operator's pick and the routing brain** decide. The brain's cheap-LLM judge is the last resort; no local classifier.
  - A different CLI is told the conversation id and the CLI, and finds the history itself.
  - Conversations are **always serial**: parallel work belongs inside a turn or in a new thread.
  - Undo window is **10 s**.
  - **Exactly-once rules** added for every action (§9).
- r4:
  - An explicit Redirect pick acts immediately (confirmed).
  - The brain is **forced** to choose; there is no "unsure" answer.
  - **After this** is used only if no model can be reached at all.
  - **One path for every cheap-model call** (`quick-ask`, §3.4), replacing three separate mechanisms.
- r5:
  - UI rethought from first principles (§7): one-line statuses instead of cards.
  - A mode chip beside Send instead of a four-option row; Send names the action.
  - Queued messages share one status.
  - Ask answers go under the question, with a marker line in the work log.
  - The mock-up is rebuilt on the app's real stylesheet and HTML.
  - Queued shrinks to a one-word tag on the message's own line; "Picked up" and the `⋯` buttons are dropped.
- r6:
  - Each CLI resumes its own most recent thread and reads only what other CLIs did since (reverses "last known thread only", which degraded context on every switch).
  - One session list in the continuation prompt serves every hop.
  - Ask and the brain keep using the run-output log for agy.
- r7 (2026-11-16):
  - The continuation prompt also carries a digest of what the other CLI sessions did, read by pa from their history files or its own output log (§5); pa's output log is named beside each session.
  - "Answer" kept (operator review).
- r8 (2026-11-16):
  - One source priority for every history read: the CLI's own file → pa's copy of the run output → pa's run summaries (§6).
  - Sessions the operator names in a message are found and read for the worker (§6.1).
  - What pa keeps of its own is stated plainly (§6): the tee copy is per run and lasts 24 h.
  - Answer is explained properly (§4.4) and offered only for a typed free-text question.
- r9 (2026-11-16): pa keeps its own copy of every CLI session — one file per session, every run's prompt and output appended at its end, deleted 2 days after the session was last active (operator decision) (§6).
- r10 (2026-12-01): a message the running reply answers while it still waits (`--covers` on a parked follow-up) closes with that reply — state `covered`, never a turn of its own (§4.1 item 8, §7.4).

---

## 0. The idea in one page

While a conversation has work running, a new message from the operator is one of:

| Kind | Example | What happens |
|---|---|---|
| **After this** | "also update the README when you're done" | Nothing running is touched. It's delivered to the same thread when the current turn ends. |
| **Redirect** | "actually use Postgres, not MySQL" | The running turn is stopped. The **same thread** continues at once, with a prompt that explicitly calls out the correction, followed by any queued messages. |
| **Ask** (`/btw`) | "how far along is it?" | The running CLI's history is read and the answer appears under the question, with a marker in the work log. The run is not touched. |

Rules:
1. **Two deciders only:** the operator's pick, else the routing brain. The brain must choose one of the kinds. Only if no model can be reached at all does the message default to After this, the safest choice.
2. **A conversation is one line of work.** One turn at a time. Parallelism happens inside a turn (the agent's own sub-agents) or in a new conversation.
3. **Each CLI resumes its own thread.** If the chosen CLI has worked on this conversation before, it resumes its own session and is told which other sessions ran since. Otherwise it starts new and is told which sessions to read. It finds the history itself.
4. **Every action happens exactly once:** a decision, a stop, a delivery, an answer, a button tap (§9).
5. **Visible and reversible.** Each follow-up shows one status. An automatic redirect waits 10 s with Undo.

---

## 1. Today, in plain terms

A follow-up sent while work is running passes through four relay stations. Each one can hold it, merge it into another message, or re-decide what it is:

1. **Send:** a word list decides whether to cancel a task that is waiting for your answer.
2. **Placement:** "Glance" word lists plus a judge model decide whether it's a status question.
3. **Route queue:** the routing brain is asked "interrupt or wait?", but its answer is ignored by default (shadow setting), so the message queues.
4. **Steer handler:** kills and restarts in a **new** session (unless `steer_resume` is on), or queues, or creates a separate run, or holds and releases after 10 minutes.

v2 removes stations 1–3 for follow-ups into a busy PWA conversation. The operator's pick or the routing brain decides once, and one handler acts.

---

## 2. Defects in the current code

**S1** = loses or destroys work · **S2** = wrong behaviour · **S3** = confusing.

| # | Sev | Defect | Where |
|---|---|---|---|
| D1 | S1 | **Removing a queued follow-up cancels the running work.** The follow-up's task id is added to the running record. The purge from "Cancel" / "Start now instead" then cancels that record, its result is discarded, and the original request never gets its answer. | `pwa-thread-steer.ts` (append arm; `handlePwaThreadCancel`), `routes.ts` `appendPurgeEntry` |
| D2 | S1 | **A side question cancels a task waiting on you.** Tasks waiting for the operator's answer are cancelled at send time unless the text exactly matches a status phrase. | `ledger.ts` createTask; `routes.ts` |
| D3 | S1 | **Redirect starts a new CLI session** with `steer_resume` off (the default). Files on disk stay; the thread's context is lost and no pointer to it is given. | `config.ts`; `pwa-thread-steer.ts` kill arm |
| D4 | S2 | **The redirect correction arrives unframed and last,** even when the thread is resumed. | `pwa-thread-steer.ts` resume fold |
| D5 | S2 | **A redirect restart gives no pointer to the previous thread.** Only the "switch decided before the turn" path names it. Mid-run failover after a resume says "resumes session `<id>` (worker claude)". That is enough for a capable agent (operator decision) as long as the wording doesn't claim the history is already loaded. | `lane-executor.ts` |
| D6 | S2 | **"Auto" never redirects** (the brain's answer is ignored by default). | `steer-resolve.ts`; the router's steer answer |
| D7 | S2 | **Ask reads the wrong file and only for Claude:** the newest transcript in the topic folder, not the run's own session; tool calls are ignored. | `glance.ts` |
| D8 | S2 | **Without the judge key, status questions become full queued turns.** | `glance.ts` |
| D9 | S2 | **Queue overflow (more than 5) starts a separate run** without context. | `thread-store.ts`; `pwa-thread-steer.ts` |
| D10 | S1 | **Queued messages can be lost on a crash.** The executor removes them from the record *before* the turn runs. A crash between that take and a successful run loses them; the restart re-runs the record's original goal instead. | `thread-store.ts` `takePendingInput`; `executor.ts` |
| D11 | S2 | **The waiting sweep duplicates tasks,** and through D1 can cancel a parked record holding other queued messages. | `waiting-sweep.ts` |
| D12 | S2 | **Parallel mode by default.** Conversations defaulted to parallel, so one conversation could run several turns at once and a follow-up was ambiguous. Always on; the switch was retired 2026-12-01. | `config.ts` |
| D13 | S3 | **Fragile state:** "newest progress marker wins" across three writers, hold and release, merging into siblings. | WAITING rule; `route-queue-drain.ts` |
| D14 | S3 | **Three controls for one choice;** the automatic decision is never shown. | `app.js` |
| D15 | S3 | **Two redirect implementations** (legacy lane engine). | `pwa-steer.ts` |

---

## 3. Deciding what a message is

### 3.1 Order

1. **Operator pick** (After this / Redirect / Ask / Answer) → final. An explicit Redirect acts immediately.
2. **Routing brain — forced choice.** One question through `quick-ask` (§3.4):
   - the TypeSafe ask first;
   - then the cheapest available model, with the same question and the same answer format.

   The question only offers the real kinds. There is no "unsure" option and no confidence threshold: whatever the brain picks is applied (confidence is recorded for measurement only). Its instructions include one tie-break, so doubt is resolved by the brain itself, inside the decision: *"If you are torn between Redirect and After this, choose After this."* With the reading agent and turn parts on (2026-11-30), the criteria widen: Ask takes any question the existing material answers, Redirect also takes additions to the running work's result, and the 0.75 ask gate is dropped.
3. **Outage fallback — After this.** Only if every model in `quick-ask` fails within the decision budget (30 s by default — generous on purpose: real calls stall and cold-start, and a late decision beats the fallback; `followups_decide_seconds`). `decided_by = fallback`, and the status reads "After this · assistant unavailable", with Redirect / Ask buttons. The message is **not** re-decided later when the brain recovers: a redirect appearing minutes later would be a surprise. The operator's buttons are the way to change it.

Removed for follow-ups into a busy conversation: the send-time word list, the Glance word lists and judge, and the separate "interrupt or wait?" ask.

### 3.2 The brain's question

- Evidence:
  - the running turn's request (≤ 600 chars) and elapsed time;
  - its last 5 progress steps;
  - the **tail of the running thread's history** (§6);
  - messages already queued;
  - whether the worker is waiting on the operator, and its question;
  - the new message.
- Answer:
  - `kind`:
    - `queue` — new or extra work for after this turn;
    - `redirect` — corrects, changes, narrows, re-prioritises or stops the current work;
    - `ask` — a question about the running work, answerable from what it has done so far, or a plain acknowledgement;
    - `answer` — offered only while the worker is waiting on a question.
  - `reason`: at most 12 plain words, shown to the operator.

### 3.4 `quick-ask` — one path for every cheap-model call

**Today there are three separate mechanisms, each with its own gaps:**

| Mechanism | Used for | Problem |
|---|---|---|
| TypeSafe ask only | Glance judge, "interrupt or wait?" | no fallback at all: without the key or during an outage, no decision (D6, D8) |
| Routing ladder rung 2 ("backup judge") | placing new requests | off by default; runs a full CLI dispatch on a pinned or top-ranked CLI (not the cheapest), with a 90 s budget; never used for follow-ups |
| Glance writer chain (cheapest Claude model with no tools, then Groq) | writing Glance answers | only when the run's CLI is Claude-family; a codex/agy run without a Groq key gets no answer |

**Proposal: one small module, `pa/src/lib/quick-ask.ts`, used for every cheap question in this design — deciding a follow-up and writing an Ask answer.**

- `quickChoice(question, {budgetMs})` returns one option of a typed choice question.
- `quickText(prompt, {budgetMs})` returns short text.
- One ladder, one deadline per call:
  1. **TypeSafe** (choice questions only; it's built for them).
  2. **Cheapest available model, one-shot, tool-less.** This reuses the Glance writer's sandboxed runner (no tools, no shell, empty folder, filtered environment).
     - The model is picked with the existing model-resolution path (`quick_lookup` tier, score 1) across **all enabled CLIs** that have a verified tool-less mode — today the Claude family — not just the run's own CLI.
     - A choice question is rendered with the routing judge's existing prompt renderer and parsed with the same validator, so every rung returns the same shape.
  3. **Groq's small model**, when a key exists.
- Budgets (revised 2026-11-16, operator: "real life can get complicated"): decide 30 s, Ask answer 60 s, both configurable. Within a choice budget TypeSafe gets at most a third and at most 10 s; the cheapest model is only tried with ≥ 5 s left after keeping 6 s back for Groq. Leases outlive their budgets (decide +30 s, answer +90 s), so a slow-but-alive call is never taken over. Stops wait up to 30 s for the stopped run to exit; a run has 60 s to report its identity before a correction falls back to the next turn.
- One log line per call: which rung answered, latency, outcome.

This fixes "no fallback" and "Claude-only answers" with one code path. It removes the Glance judge and the separate steer ask for PWA follow-ups. Other CLIs join the cheap rung once their no-tools flags are verified live.

*Not changed now (noted for later):* routing's rung 2 could call `quickChoice` instead of a 90 s full CLI dispatch. That's outside this design's scope and would need its own review.

### 3.3 Learning from corrections

Every operator correction is stored as a labelled example: Undo, Redirect now, "Ask the worker instead", or "Make it …". The examples give an accuracy figure (corrected ÷ automatic) and form an eval set for the brain prompt. A message can be corrected more than once (editing a correction that is still counting down holds it as After this, then redirects it again), so the **last** entry per message is its final label.

---

## 4. What each kind does

### 4.1 After this

1. The message goes into the running record's inbox as `{id: taskId, kind: 'queue', text}`. Its id makes a repeat add a no-op.
2. When the current turn ends, the same thread is resumed **once** with every queued item, in send order. The prompt uses the existing "Batched: N messages" header and the one-answer contract.
3. There is no cap of 5. A long queue is delivered in groups over consecutive turns; nothing starts a separate run (fixes D9).
4. **Remove** takes only that item out. The record and the run are never touched (fixes D1).
5. **Edit** changes the text while the item is still waiting.
6. **Redirect now** turns the item into a redirect.
7. If the turn already finished, the thread is woken with the message (existing continuation path).
8. If the running reply answers it first — `--covers` accepts a still-waiting follow-up (2026-12-01) — it closes with that reply instead: the row ends `covered`, the waiting item comes off the lane record, and it is never delivered as its own turn. On screen it joins the answering turn as one more request line.

### 4.2 Redirect

A CLI in headless mode can't take new input mid-run, so "correct the current turn" means: **stop it, then immediately resume the same thread with a prompt that explicitly calls out the correction.** The thread keeps everything it already did.

1. **Undo window: 10 s**, for automatic decisions only. The status shows "Redirecting in 10 s · Undo · Redirect now". An explicit Redirect pick acts immediately.
2. **Stop:** kill only with proof of identity — the record's own dispatch id and run number (§9). If the run has already finished, there's nothing to stop: the correction becomes the next turn. There is no "couldn't interrupt" state.
3. **Continue the thread** (§5: the chosen CLI resumes its own thread if it has one) with:

```
[From the operator, about the work in progress — apply it now. It may change the work, add to it, or both: where it conflicts with the earlier instruction it wins, and what it adds belongs in this same turn and its one answer. Keep finished work that still applies. If you were stopped mid-step, pick up from where the work actually is. When an added item is finished before the rest of the work, share it as a part of this turn (task_complete.py --part, as the rules describe) and keep going.]
Change or addition:
<redirect message(s), in send order>

[Also queued for after this work — handle these next, in the order they were sent:]
1. <queued message>
2. <queued message>
```

4. **Queued messages join this turn**, clearly separated and ordered after the correction — up to 5, the same per-turn cap as any turn; the rest follow in the next turn, in order. Asks are never included.
5. **Rapid corrections merge.** A second redirect that arrives before the continued turn has made progress is added to the same correction block. There is no second stop.

### 4.3 Ask (`/btw`)

1. Read the running thread's history (§6), for any CLI.
2. `quickText` (§3.4) writes at most 3 short sentences from that history plus the ledger's progress. A plain acknowledgement ("thanks", "ok") gets no text, just ✓ Seen. If no model is available, the answer is a template: "It's running — last step: <step>, 12 min in."
3. The answer appears under the question, with a marker line in the work log (§7.5). The run, its thread and its inbox are untouched.
4. If the run finishes while the answer is being written, it's still delivered ("It just finished: …").
5. A question the worker is waiting on stays open. Only an `answer` closes it, or a `redirect` replaces it (fixes D2).

### 4.4 Answer — replying to a question the worker is waiting on

**Why it exists.** Sometimes the worker stops and asks *you* something — "Which AWS account should I use?" — through a typed question (`task_input.py create --kind text`). The conversation then sits in *Needs you* until you reply. Before v2, any message you sent into the conversation at that moment **cancelled the open question** (unless its words happened to match a fixed status phrase), so typing "use the staging account" in the composer killed the question instead of answering it (defect D2).

Not cancelling the question fixes the damage. Answer goes one step further: **the message you type becomes the answer to that question**, exactly as if you had typed it into the question's own card. The worker resumes with it; the question closes; your message shows `✓ Sent as your answer`.

**When it is offered — and only then.**
- Only while a worker is waiting on a **free-text** question in this conversation. A choice, form or sign-in card is answered on the card itself; Answer never appears for those.
- In the composer's `▾` menu, **Answer** takes the place of *Send after* for that time.
- The routing brain may pick it for a plain Send only in the same situation (it is offered as a choice only then), when the message reads like a reply to the question ("use the staging account", "yes, go ahead"). A message that reads like a question of its own ("btw how long will it take?") is an Ask, and the worker's question stays open.
- If the question was answered or withdrawn by the time your message is handled, the message is treated as ordinary After-this work instead — never lost.

---

## 5. Continuing the thread — "each CLI resumes its own thread"

The record keeps a **thread lineage**: one entry per CLI session that has worked on this conversation, each holding the CLI, the session id, its history location (§6), and when it started and last ran. A CLI has at most one live entry. Its newest session replaces its older one, so "its own thread" always means that CLI's most recent session in this conversation.

The routing brain picks the CLI for the next turn, from its existing dispatch decision (chain, pins, availability). Then:

| Next CLI | What happens |
|---|---|
| Has its own usable thread in this conversation (same CLI, or resume-compatible: claude ↔ zclaude) | **Native resume of its own thread:** `claude --resume <id>`, `codex exec … resume <id>`, `agy --conversation <id>`, `devin -r <id>`, `kilo/opencode -s <id>`. If other CLIs worked on the conversation since this one last ran, the prompt lists those sessions and says to read what they did after this CLI's last turn. |
| Has no usable thread here | New session. The prompt lists the conversation's sessions, newest first, and says to read their history before continuing. This new session becomes that CLI's thread. |

Example: Claude works → a redirect goes to Codex → later the brain picks Claude again.
- Claude **resumes its own thread**, with everything it did natively in context.
- Its prompt names only the delta: Codex's session and the time Claude last ran.
- It doesn't rebuild the conversation from Codex's file, which holds only what Codex chose to read. So context doesn't degrade with each switch.

**One prompt for every hop.** The continuation block is the same text for every CLI in a failover chain. The agent works out which part it already has:

```
This conversation has been worked on in these sessions (newest first):
  - Codex, session <id>, 14:02 → now     (history probably at <path>)
  - Claude, session <id>, 13:10 → 14:02  (history probably at <path>)
Read whatever part of this history your own session doesn't already contain, then continue.
```

- A resumed Claude reads only the Codex part; a fresh hop reads both.
- The agent finds the history itself (operator decision); the paths are hints, included only when pa knows them.
- **r7 (2026-11-16): pa also hands over what it can read itself.** Besides the paths, the prompt carries a digest of the other sessions, read by `session-history.ts` (the same reader Ask uses) from each CLI's own history file, falling back to pa's own copy (§6, also listed by path):
  - resuming its own thread: `## What the other sessions did since your last turn` — only the events after this CLI's last run (when the history is dated; an undated log gives its newest activity and says so);
  - starting fresh: `## What happened in those sessions` — each session's newest activity;
  - newest session first, ≤ 1,400 characters per session and 2,400 in total; the prompt's own boilerplate is stripped so only what each turn was asked, said, ran, edited and got back remains. The files stay the full record.
- This replaces today's wording, which claims the history is already loaded (fixes D4/D5).

Further rules:
- **Unusable thread** (older than 24 h, or its history deleted): that CLI is treated as having no thread. If no session is readable at all, the prompt also carries the original request and the last result from the ledger.
- **Resume is no longer behind a flag.** `voice_inbox.steer_resume` is retired: a redirect always resumes when the thread is usable (fixes D3).
- **The mid-run session capture writes into that CLI's own lineage entry** and no longer overwrites a single shared slot (fixes D6).

**Can a CLI read another CLI's history?**

| CLI | Readable? |
|---|---|
| Claude | yes — plain JSONL |
| Codex | yes — a plain-JSONL "rollout" file per session under `~/.codex/sessions/…` |
| agy | **not reliably** — a binary `.pb` with no published schema |

For agy, the dependable source is pa's own run-output log (§6), and that path is the hint given.

---

## 6. Reading history for Ask and for the brain (server side)

The server reads history itself only to answer Ask and to give the brain evidence. It uses two sources, both located **from the record** (session id, CLI, run output path) and never by "newest file in a folder" (fixes D7).

| Source | Covers |
|---|---|
| **Native history**, by session id | claude-family (JSONL), codex (rollout JSONL, found by id), agy (`.pb` text extraction) |
| **Run output log** — pa already tees every dispatch's output to `~/.pa/logs/worker-tee/<contextId>.out`; v2 records that path on the record when the run starts | **every CLI** (stream-JSON CLIs give messages, tool calls and results; plain-text CLIs give their printed output) |

The reader (`pa/src/lib/session-history.ts`, new):
- reads only the end of each file (up to 256 KiB), so it works on files still being written;
- produces a short event list: *said*, *ran*, *edited*, *result*, *error*;
- redacts secrets.

**Source priority (r8).** Every reader — Ask, the brain's evidence, the continuation digest (§5) and sessions the operator names (§6.1) — takes the best source it can read:

1. **The CLI's own history file** — the source of truth. Exception: agy's store is binary (`.pb`/`.db`) and only yields loose text fragments, so there pa's copy is preferred when one exists.
2. **pa's own copy** — its per-session copy (r9: the prompt and output of every run of that session, kept 2 days past the session's last activity), plus the worker tee of a run still in progress.
3. **pa's run summaries** (`~/.pa/turn-traces.jsonl`) — one line per run: commands, files touched, errors, outcome. A summary, used only when neither above can be read.

**What pa keeps of its own (facts, 2026-11-16; session copies added in r9):**

| pa's copy | What it holds | How long | Found by |
|---|---|---|---|
| **session copy** `session-copies/<cli>--<session id>.jsonl` (r9) | ONE file per CLI session: for every run, a header (run id, times, outcome), the prompt pa sent, and the run's output (its newest 8 MB), all redacted. Written by `worker-exec` at the end of each run that has a session id. | **2 days since the session was last active** (`session-copies-gc`; operator decision 2026-11-16) | session id, directly |
| worker tee `logs/worker-tee/<contextId>.out` | the CLI's raw **stdout** for ONE run. For stream-JSON CLIs (claude family, codex) that is every message, tool call and tool result of that run — close to the transcript for that run. For plain-text CLIs (agy, devin) it is what they printed. It does **not** hold the prompt pa sent in, and each run is a separate file. | **24 hours** (`worker-tee-gc`) | the lane record (latest run per CLI), or a scan of the tee folder for the session id |
| run summaries `turn-traces.jsonl` | per run: worker, model, session id, outcome, duration, commands, files, errors, tool-call names (capped, redacted). Codex runs are not parsed (no tool detail). | live file + rotated shards kept **90 days** | session id |
| voice-inbox ledger | each message, its progress steps, the final answer | permanent | conversation |

Since r9, tier 2 is the session copy: a conversation continued within 2 days of its last activity always has pa's own record of every run, even when the CLI's own file is binary, moved or deleted. The tee still covers the run in progress (the copy is written when a run ends).

### 6.1 Sessions the operator names (r8)

A message may point at a CLI session outside the conversation — "continue from codex session 0199aa…", often a session the operator ran in their own terminal. pa spots the reference (a session id — UUID, or opencode/kilo `ses_…` — with the CLI named just before it, when it is), finds it in ANY folder (claude's projects, codex's rollouts, agy's conversations; the named CLI first, else every CLI), reads it by the priority above, and adds a `## Sessions named in the message` section to the worker's prompt: each session's digest and where it came from — or plainly "not found". Up to 3 sessions, ≤ 3,000 characters each, 6,000 in total. An Ask that names a session gets the same reading as evidence.

---

## 7. User interface

Mock-up on the real app styles, with today's screens beside the proposal: `projects/voice-inbox/docs/followups-v2-mockup.html`.

### 7.1 Design principles

1. **The message is the thing; its status is metadata.** A status is one short line under the message (like "Delivered"), never a card bigger than the message.
2. **Say it once.** No repeating the running task's title. Today it shows 4 times on one screen.
3. **Colour means something.** Amber = happening now or needs you. Queued = neutral. Quick answer = the app's purple. Settled = faint.
4. **The button says what will happen.** Send / Send after / Redirect now / Ask.
5. **The default costs nothing.** No extra row in the composer; the choice is one tap away.
6. **Things that belong together sit together.** An answer sits under its question. Queued messages that go in together share one status.
7. **Only true, useful words.** No "1st in line": all queued messages go in together.
8. **Light to look at, easy to hit.** Text buttons with 44 px touch areas instead of grey slabs.

### 7.2 What's wrong with today's screen

- The "Queued next" pill is allowed to shrink inside a flex row, so it wraps onto two lines.
- The sentence beside it repeats the task title and runs to 4 lines.
- Two full-size buttons make a low-priority state the loudest thing on screen.
- Amber says "needs you" when it doesn't.
- The composer's "Auto ⇄" chip silently cycles through three states, and Send never says what will happen.

### 7.3 Composer while work is running

- **No extra row, no extra chip.** Send becomes a split button. The main part carries the verb; a small `▾` segment attached to it opens the menu. The `▾` appears only while work runs, and the button resets to plain "Send" after each send.
- The menu items are the button's own verbs, each with a one-line explanation:

| Item | Explanation | Sends as |
|---|---|---|
| Send (default) | the assistant works out what you mean | auto |
| Send after | waits until the current work finishes | queue |
| Redirect now | stops it and continues with your change | redirect |
| Ask | quick answer — the work keeps going | ask |
| Answer (replaces Send after only while the worker waits on a typed question, §4.4) | your message becomes the answer to its question | answer |

- While recording, the button reads "Stop and …" with the same verb. While the worker is waiting on your answer, **Answer** replaces Send after.
- Why a split button instead of an `Auto ▾` chip:
  - the chip repeated the verb the button already showed;
  - chip plus a long verb ("Redirect now") overflowed the bar at phone width;
  - it put two "Auto" chips (model and mode) side by side.
- **No "into …" in the composer when the conversation is on screen.** Its title already heads the page. Replying from the list (conversation not on screen), or giving feedback, shows the full name on its own line under the pill row — "Replying to: …" / "About: …", two lines at most, never cut to "Mi…". *Shipped in v230.*
- This replaces the cycling chip, the two-option strip and the 10-minute confirm sheet.

### 7.4 Status under each follow-up

A follow-up's status is **one line** directly under the message, indented like the rest of the turn: an icon and 1–3 words, then optional detail, then at most one action.

| State | Line | Colour | Action |
|---|---|---|---|
| deciding | `● Reading…` | faint | — |
| queued | **no status line.** The message text is dimmed, with a one-word tag at the end of its own line: `🕓 Queued`. When it goes in, the tag simply disappears. | faint | — (tap the message) |
| queued, no model reachable | same `🕓 Queued` tag; the reason ("assistant unavailable") is shown in the message's options sheet | faint | — |
| auto redirect | `↪ Redirecting in 7 s  Undo` on one line; under it a thin countdown bar captioned with the brain's reason in ≤ 4 faint words (`sounds like a change`). The full reason is in the message's options. | amber | **Undo** |
| redirect in progress | `↪ Redirecting… · stopping the current step` | amber | — |
| redirected | `↪ Redirected · being applied now` / `· Codex continues from Claude's session` | faint | — |
| answering / answered | `💬 Answering…`, then the answer itself (§7.5) | purple | — |
| acknowledged | `✓ Seen` | faint | — |
| covered (2026-12-01) | `✓ Answered with the reply above` — only when the answering turn is not on screen; otherwise the message is listed inside that turn | faint | — |
| removed / failed | `Removed` / `Couldn't deliver` | faint / amber | — / Retry |

- **Per-message actions:** tap a follow-up to open a short sheet: Redirect now · Ask instead · Edit · Remove (only the ones that make sense in its current state). There are no `⋯` buttons; long-press keeps its existing meaning (feedback).
- Only an **automatic** decision explains itself, in one phrase on its status line. A decision you made needs no explanation.

### 7.5 Ask answers

- The answer appears **directly under the question** (proximity: it's where you are looking after sending).
- It has a thin purple edge, up to 3 sentences, and a source line: "Quick answer from the live Claude session · the work kept going", or "from the progress log" when no history file was readable.
- The work log keeps **one marker line** at that moment — `💬 You asked how far along it was ↓` — and tapping it scrolls to the answer. The history of the work stays complete without repeating the answer.
- **Depth tiers (2026-11-30).** A busy-time Ask answers the question itself, not just status. Pass 1 (half the answer budget) reads the conversation record (earlier turns, notes, earlier side-thread Q&A), the last 12 progress steps and the running session's digest. When the model says it cannot find the answer, pass 2 runs a keyword search over the whole ledger record (every step and full answers, uncapped) and every CLI session of every lane record the conversation owns, then asks again with up to 12,000 characters of excerpts. The source line then reads "From the earlier sessions of this conversation" or "From this conversation's full history". The Notes-panel Ask escalates the same way (up to twice its budget). Any tier-3 failure returns the first answer. The code lives in `conversation-context.ts` (search), `followup-engine.ts` (`deepSearch`, `deepen`) and `thread-notes-engine.ts`.
- This changes the r2/r3 placement (answer inside the work log) for a stated reason: the work log is often collapsed and sits above your message. The marker line keeps the "in the working section" link you asked for.

### 7.6 After a redirect

- The correction and any queued messages go into the continuing turn. The queued messages' tags disappear, the correction keeps a faint `↪ Redirected` line, and the work toggle reads "… · 3 messages together" (existing grouping).
- The work log marks the moment: `↪ Redirected by you — continuing the same session with your change`. Cross-CLI: `… — Codex continues from Claude's session`.

### 7.7 Words never shown

"steer", "interrupt", "fold", "supersede", "queued-instead", "1st in line".

---

## 8. How it is wired

When a PWA conversation is busy, **the voice-inbox server handles a follow-up itself**:

```
you send → recorded → operator pick or routing brain (once) →
   After this → running thread's inbox
   Redirect   → (10 s undo if automatic) → stop → resume the last thread with the correction
   Ask        → read history → answer under the question (+ marker in the work log)
```

When the conversation is not busy, a message is an ordinary next turn, as today. Telegram is unchanged.

**Always serial.** Every PWA conversation is serial: one turn at a time, follow-ups as above. A new, unrelated request sent into a busy conversation is simply "After this". Parallel work means starting a new conversation, or the agent parallelising inside its turn. Existing conversations that have two runs in flight when v2 is switched on finish as they are; new follow-ups attach to the newest run.

| Module | Job |
|---|---|
| `followups.ts` | the only writer of the `followups` table |
| `followup-intake.ts` | picks up new follow-ups (on send, on transcript) and runs decide → act, one conversation at a time, in send order |
| `followup-decide.ts` | operator pick → routing brain via `quick-ask` (forced choice) → outage fallback After this |
| `quick-ask.ts` (pa) | the one cheap-model path: TypeSafe → cheapest tool-less model → Groq (§3.4) |
| `followup-apply.ts` | After this / Redirect on the lane store (the single redirect implementation for PWA) |
| `followup-ask.ts` | history + ledger → answer → work-log block |
| `followup-reconcile.ts` | every 2 s, finishes anything half-done (§9); replaces the waiting sweep for these messages |
| `session-history.ts` (pa) | history readers (§6) |
| thread-store (pa, additive) | inbox items with ids (add once, remove/edit by id, two-phase take), lineage, run output path |
| lane-executor | continuation wording (§5); correction prompt (§4.2) |

**Data.** New `followups` table (ledger schema v26), one row per follow-up:
- `task_id`, `conversation_id`, `seq`;
- `requested`, `kind`, `decided_by` (operator | brain | fallback), `answered_by` (typesafe | model:<cli/model> | groq), `reason`;
- `state`, `version`;
- `target_record`, `target_run_seq`, `target_dispatch`;
- `undo_until`, `continued_on`, `attempts`, `last_error`, timestamps.

Plus an action log, `followup_actions(action_id PK, task_id, action, result, at)`, and an event per change for the audit trail.

---

## 9. Exactly-once rules

States:
- `new → deciding → decided`, then:
  - `queued → picked_up`
  - `redirect_waiting → redirecting → redirected → picked_up`
  - `answering → answered`
- also: `removed`, `failed`.

Every change is **"move to Y only if still in X"** in one database statement, and bumps `version`.

| What | What could go wrong | Guard |
|---|---|---|
| Sending | app retries after a lost response → two follow-ups | `client_request_id` (existing) returns the first task |
| Deciding | intake and reconciler both decide | a decision lease: `new → deciding` records who holds it and until when; only the holder may write `decided`; an expired lease can be taken over |
| Button taps (Undo, Redirect now, Edit, Remove, Make it …) | double tap, two phones, network retry | each tap carries an `action_id`. The server stores its result in `followup_actions`; a repeat returns the stored result without acting again. A tap that's no longer valid (e.g. Undo after the redirect started) gets "already redirected" plus the current state, and the button disappears. The UI disables a button while its request is in flight. |
| Undo vs. the 10 s timer | both fire | both are the same `redirect_waiting → …` move; the first wins, the other is a no-op |
| Stopping the run | stopped twice, or the wrong run stopped | stop only if the record is still on `target_run_seq` **and** the dispatch id matches. Continuing bumps the run number, so a repeated stop finds a different run and does nothing. |
| Adding to the inbox | added twice | the item id is the task id; a second add is a no-op |
| Delivering to the CLI | lost on a crash (D10), or delivered twice | **two-phase take:** items are *marked* with the run number that took them, not deleted. They are removed only when that run finishes. If the run dies, the next run picks them up again. Each item carries its task id, and closing a task twice is refused (`task_complete.py`), so the operator sees exactly **one** answer per message. |
| "Picked up" | shown although the run never started | set when the run actually starts (dispatch-started phase), not when items are taken |
| Ask answer | answered twice | `answering → answered` move, and the completion refuses an already-closed task |
| Status updates in the app | arrive out of order | the app ignores a follow-up update whose `version` is older than the one it shows |
| Restart at any point | half-done work | reconciler (below) |

Reconciler, every 2 s:

| Found | Action |
|---|---|
| `deciding`, lease expired | decide again |
| `redirect_waiting`, undo time passed | redirect |
| `redirecting`, run still on the old run number | stop again (identity-checked) |
| `redirecting`, stopped but not continued | continue (existing lane reconcile) |
| `queued`, item missing and run ended | put it back (same id) and wake the thread |
| `answering`, answer already written | mark `answered` |

---

## 10. API

| Endpoint | Change |
|---|---|
| `POST /tasks` | `intent: auto \| queue \| redirect \| ask \| answer` (the old `steer` maps to it); response includes `followup {state, kind, version}` |
| `GET /conversations/:id` | each task carries `followup`; the conversation carries `waiting: [...]` in order |
| `POST /followups/:taskId/actions` | body `{action_id, action: undo \| redirect_now \| remove \| make, to?, text?}` — one endpoint, idempotent by `action_id` |
| `POST /tasks/:id/cancel` | for a queued follow-up: same as `remove` |

The event stream pushes `followup.updated` (with `version`).

---

## 11. Rollout

```yaml
voice_inbox:
  followups_undo_seconds: 10
```

- Always on; the switch was retired 2026-12-01.
- Requires the unified PWA lane engine.
- Messages sent before the switch finish on the old path.
- `steer_resume` is ignored under v2.
- Once v2 is verified, retired for PWA (kept for Telegram): the Glance pre-check, the `auto` steer ask, `pwa-steer.ts`, the waiting sweep, the marker-based waiting rule.

---

## 12. Testing with mocks (no CLIs or routing brain here)

**Fakes:**
- **Fake CLIs** (claude-, codex-, agy-style). They write real-format history and output-log files while "working", report a session id, obey stop, continue the same history when resumed, and record every prompt and flag. Failover can be scripted.
- **Fake `quick-ask` rungs** (TypeSafe, cheapest model, Groq): scripted answers, delays, failures.
- **Fake clock and a restart helper** that drops memory and rebuilds from disk.
- **Two fake app clients** for double-tap and two-device tests.

**Runner:** Node's built-in test runner, using Node 22's built-in TypeScript and SQLite (checked in this sandbox).

| # | Scenario | Expected |
|---|---|---|
| S1 | "also update the README after" | after this → delivered when the turn ends, same thread |
| S2 | three queued | one turn, in order |
| S3 | "actually use Postgres" (auto) | 10 s undo → stop by id → `--resume <id>`, correction first |
| S4 | S3 + two queued | one combined turn: correction, then queued list |
| S5 | redirect, brain picks codex, only claude has worked so far | codex new session; prompt lists claude's session; codex gets its own lineage entry |
| S6 | then redirect back to claude | claude **resumes its own thread**; prompt lists codex's session as newer, to read only that part |
| S7 | resumed claude turn fails over to codex | codex gets the same session list; with no own thread, it reads all of it |
| S8 | "how far along?" on claude / codex / agy / devin runs | answered from native history or run output log; run untouched |
| S9 | TypeSafe down | cheapest model decides, same answer shape; `decided_by = brain`, `answered_by = model:…` |
| S10 | every model down | After this within the decision budget (30 s), `decided_by = fallback`; status shows "assistant unavailable"; operator taps Ask → answered |
| S11 | brain recovers after a fallback | the message is **not** re-decided |
| S12 | remove a queued message (D1) | only that item removed; the running work completes |
| S13 | Undo inside 10 s | after this; no stop sent |
| S14 | Undo tapped at 9.9 s while the timer fires | exactly one outcome; the app shows it |
| S15 | double tap "Redirect now"; same tap from two phones | one stop, one turn |
| S16 | network retry of "Remove" | removed once; second call returns the stored result |
| S17 | redirect as the run finishes | correction is the next turn |
| S18 | two redirects 3 s apart | one stop, one turn, both corrections |
| S19 | restart during the undo window | redirect once after restart |
| S20 | restart after stop, before continue | continued once |
| S21 | crash after queued items were taken, before the run finished (D10) | items re-delivered; one answer per message |
| S22 | worker waiting on a question + "btw how long?" (D2) | ask; the question stays open |
| S23 | worker waiting + "use the staging account" | answer path |
| S24 | eight queued (D9) | no extra run; in order over turns |
| S25 | unrelated new request while busy | after this (serial) |
| S26 | voice follow-up | decided after the transcript arrives |
| S27 | duplicate send | one follow-up |
| S28 | newer transcript from another conversation in the same folder (D7) | reader uses the record's session |
| S29 | last thread expired | new session with the continue line + ledger summary |
| S30 | "thanks" | ✓ Seen, nothing else |
| S31 | conversation not busy | normal next turn |

---

## 13. Build order

1. `followups` table + state module + action log + API read model
2. thread-store: inbox items with ids, two-phase take, lineage, run output path
3. `session-history.ts` + fixtures (claude, codex, agy, output logs)
4. `quick-ask` module (+ fakes) and decide: forced-choice brain question, outage fallback
5. actions: after this, redirect (undo, stop, continue, merge), ask
6. continuation wording + correction prompt; retire `steer_resume`; force serial for PWA
7. reconciler + restart tests
8. UI (per the mock-up); remove the old controls
9. scenario harness S1–S31
10. docs (`CONTRACTS.md`, `FEATURE-NOTES.md`), flag, retirement list

---

## 14. Decisions log

| Question | Decision |
|---|---|
| Redirect on the same CLI | always resume the same thread; `steer_resume` retired |
| Different CLI | resumes its **own** thread if it has one, else starts new; one session list in the prompt (newest first); it finds the history itself (r6, reversing r2–r5's "last known thread only") |
| Who decides | operator pick, else the routing brain (forced choice); After this only if no model is reachable |
| Cheap-model calls | one `quick-ask` path (TypeSafe → cheapest tool-less model → Groq) |
| Queued messages during a redirect | joined into the redirect turn, after the correction |
| Undo | 10 s for automatic redirects, inline on the message; an explicit Redirect acts immediately |
| Composer | split Send button (verb + `▾` menu); no extra row or chip; the target conversation is named on its own line only when it isn't on screen (v230) |
| Follow-up status | queued = dimmed text + one-word `Queued` tag on the same line (no status line); other states = one short line under the message; tap a message for its actions |
| Ask | every CLI; answer under the question, one marker line in the work log (r5; proposed change from r2–r4) |
| Conversations | always serial; parallel work = new conversation or inside a turn |

No open questions.

---

## 15. As built (2026-11-15)

What shipped, and where it differs from the plan above:

| Plan | As built |
|---|---|
| `followup-intake/decide/apply/ask/reconcile.ts` (§8) | ONE module, `src/followup-engine.ts` (tick = decide in parallel, act in send order per conversation; `act` = operator taps; the reconciler is the same tick), plus `src/followups.ts` (the only writer of the tables) and `src/followup-wiring.ts` (production deps). The scenario harness injects fakes for every dependency. |
| `answered_by` column | `rung` (`typesafe` \| `model` \| `groq`) + `decided_by` |
| an event per change for the audit trail | the row's `version`, the `followup_actions` log, and `logs/followup-corrections.jsonl` (every operator correction of an automatic decision — the eval set's labels). No extra ledger events: live updates ride the existing `changed` ping. |
| `followup.updated` push event | not needed — any ledger write already pings `changed` (`PRAGMA data_version`). |
| "retire `steer_resume`" | under v2 a redirect always continues the sessions; the legacy flag stays for the legacy path with its default flipped to ON. |
| reconciler every 2 s | the channel engine's tick (un-awaited, single-flight). |
| voice follow-ups | decided once the transcript lands (`transcribing` rows are skipped; the voice-inbox fallback job leaves tasks owned by a live follow-up alone). |
| busy / list status | a follow-up the engine still holds counts as WAITING for the conversation chip (`taskStatusInputsFor`), so a busy conversation reads "Working on it", not "Received". |
| — | one redirect per record at a time (an in-process guard: a tap meeting the engine tick could otherwise withdraw the first stop's interrupt signal and let the stopped run retry its old turn); taps return at once and the engine finishes the stop |
| — | a run adopted after a server restart is stopped but continued by restart adoption's watcher; orphaned records belong to the lane reconciler's A3 re-dispatch (which carries the items) when it is wired |
| — | a turn with follow-up items on a record with no captured session carries the goal, its answer so far and the messages (the fresh build used to run the goal alone and drop them) |
| rollback by kill switch | undecided follow-ups are released to ordinary placement once; items already on a record are delivered by the record |
| cross-CLI hand-over = paths only (§5) | paths **plus** a digest of what the other sessions did (r7, §5), from their own history files or pa's output log. |
| — | sessions the operator names in a message are read for the worker (r8, §6.1); source priority own file → pa's copy → pa's run summaries (§6). |

| pa's copy = the 24 h, per-run worker tee | a per-session copy of every run (prompt + output), kept 2 days since the session was last active (r9, §6; operator decision). |

No open items.

Verified with mocks only (no CLI, no routing brain in this sandbox):
`src/tests/followups-v2-scenarios.test.ts` (S1–S43 — the design's S1–S31 plus the cross-CLI, named-session, session-copy and deep-recheck scenarios — over the real ledger, real
pa thread store/executor/lane executor/session history and the real
`task_complete.py`, with fake claude/codex/agy CLIs writing real-format
history and a fake brain), `src/tests/followups-v2-routes.test.ts` (HTTP
edge), `pa/tests/followups-v2-core.test.ts` (pending items, lineage, history
readers, quick-ask ladder, classifier, answer writer), and a Playwright pass
over the real shell + router on a seeded ledger (screens under
`docs/mockup-preview/`). Not verified here: live CLI resume behaviour per CLI,
the codex rollout file naming on a real install, TypeSafe/Groq latency.
