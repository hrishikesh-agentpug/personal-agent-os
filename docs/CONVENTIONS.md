> **Post-WP-12 note (2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. Sections describing bot setup, the bot process, the Task Scheduler task, `pa bot` verbs, TELEGRAM_* envs and the bot log describe FROZEN HISTORY only — the live operator surface is the voice-inbox pwa card + the `pa notify` outbox floor.

# Repository Conventions

> Audience: anyone working in a pa-framework deployment — substrate maintainers, project authors, and AI agents editing the codebase.

These conventions prevent the working tree from accumulating loose junk. They apply to BOTH the public framework repo and any private fork of it.

## Repository structure

### Top-level layout

```
<repo-root>/
├── README.md              ← public docs
├── LICENSE                ← public
├── CLAUDE.md              ← private brain (gitignored from public framework)
├── FILE_INVENTORY.md      ← private brain router (gitignored); real content in inventory/
├── inventory/             ← private brain sub-files, split out of FILE_INVENTORY.md for size (2026-08-07)
├── BACKLOG.md             ← private (gitignored)
├── backlog/               ← private brain sub-files, split out of BACKLOG.md for size (2026-08-07)
├── MEMORY.md              ← optional private memory index (gitignored, auto-managed when used)
├── AGENTS.md, GEMINI.md   ← private compatibility aliases; prefer filesystem links to CLAUDE.md
├── .gitignore             ← shared
├── pa/                    ← framework substrate (CLI, workers, scheduler, libs)
├── projects/              ← user projects + the shipped sample(s)
├── docs/                  ← public framework documentation
├── examples/              ← public sample configs, sample skills
├── plans/                 ← plan records; only README.md is tracked (records live in ${PA_PROFILE_ROOT}/plans/)
└── scratch/               ← WIP, ad-hoc scripts (gitignored from both repos)
```

**Repo root is sparse.** Nothing besides the files above lives at root. Personal docs, exports, images, ad-hoc scripts, and conversation dumps all have proper homes elsewhere.

### Brain-file alias convention

Maintain one canonical root brain file: `CLAUDE.md`.

- `AGENTS.md` and `GEMINI.md` exist for tool compatibility, not as independent documents.
- Prefer symbolic links to `CLAUDE.md`.
- On Windows setups without symlink privilege, use hard links as the next-best aliasing fallback.
- If neither link type is available on a target machine, copied aliases are still derived artifacts and should be refreshed from `CLAUDE.md`, never edited first.

### Maintainer two-repo topology

The maintainer deployment uses two git repos: the framework repo (this checkout, the only
published tree) and a profile data repo (`profile.data_repo` / `PA_PROFILE_ROOT`) that holds
that deployment's private data and plan records. A private file lives at the same relative
path under the profile root as its public counterpart. In single mode, with no profile repo
set, the profile root is this checkout and `plans/` is git-ignored. Convention and pointer
line: [`placement.md`](placement.md) § Private counterparts.

### Per-project structure

Every `projects/<x>/` follows the same layout:

```
projects/<x>/
├── README.md              ← what this project does
├── requirements.txt       ← Python deps (if any)
├── package.json           ← Node deps (if any)
├── scripts/               ← reusable executable code
├── tests/                 ← unit + integration tests
├── data/
│   ├── raw/               ← inputs (gitignored — external data sources)
│   ├── processed/         ← derived (gitignored by default)
│   └── exports/           ← final artifacts (gitignored)
└── scratch/               ← project-local WIP (gitignored everywhere)
```

Skills the framework ships as samples live under `examples/skills/<name>/skill.md` (public), NOT under `projects/`. User-installed skills live in `~/.pa/skills/<name>/` (outside the repo).

## Brain-file organization

This repo's brain files (`CLAUDE.md`, `FILE_INVENTORY.md`, `BACKLOG.md`, and their
extracted sub-files) had no size or split convention until 2026-08-07, despite one
already having been extracted once ("keep this file under its size budget," with no
number ever attached). This section is that convention, defined once so it doesn't need
rediscovering next time a brain file bloats.

**(a) Size budgets — char-based, not line-based.** This repo's prose is dense
single-paragraph-per-bullet, well past the ~80-100 chars/line the usual "~300-500 line
CLAUDE.md" community guidance assumes — a line budget is the wrong unit here.

| Class | Soft | Hard | Action at hard |
|---|---|---|---|
| Root `CLAUDE.md` (auto-loaded every session) | 40,000 chars | 48,000 chars | run `/shorten-brain`, extract a topic file |
| Directory-scoped `CLAUDE.md` (auto-loads on demand, stacks on root) | 8,000 chars | 12,000 chars (35,722 for `projects/telegram-bot`: 19,000 AI-246 WP-E 2026-09-15, 21,000 transcription wave 2026-09-16, 22,000 router-metadata wave 2026-09-20, 23,000 topic-lifecycle rules 2026-09-24, 23.5k phase-4 placement demotion 2026-09-26, 33,637 budget raise 2026-10-30 (failover wave; per docs-lint.ts), →35,300 ENOTEMPTY teardown-race rule 2026-11-01, →35,722 e2e-harness row 2026-11-03 (both per docs-lint.ts); 74,900 for `projects/voice-inbox`: 16k→19k AI-246 live-screencast, →22k archive-search + footer-fix, →24k P4 form-set (2026-09-15), →25k P6 device-awareness and →27k transcription (2026-09-16), →28k router-metadata (2026-09-20), →31k provenance-telemetry (2026-09-22), →34k topic-lifecycle rules, →35.5k mint-guard rules (2026-09-24), →46k channel wave W5 pair-endpoint/inbox_topic rule bullet on a file already ~3.7k over at HEAD (2026-09-28), →61k B-gate fix (2026-10-02), →66k shorten-brain 28→0 lint violations + three landed waves’ deferred brain rows (2026-10-15), →68k phase-2 split contract + structural pins + slice-stub rows (2026-10-16), →68.5k AI-469 + session-capture rows on a same-day-trim file (2026-10-18), →72k 2026-10-31 push-gate fix (failover/glance brain rows, per docs-lint.ts), →74.9k 2026-11-03 live-lines rows (enqueue-time queued marker, SHELL twins, dictation readDictation-dir, deferral-promise close guard) — all under the recorded-justification rule below; →85,103 operator model-select wave 2026-11-14 (six raises 2026-11-08→14; full chain in docs-lint.ts), →87,224 telegram-elimination 2026-11-14 (SSO-login rows + telegram-freeze tombstones), →94,086 cloud-gateway 2026-11-18 (two same-day raises; full chain in docs-lint.ts), →95,148 push-gate repair 2026-11-23 (94,648 measured; shorten pass still DUE); →96,719 2026-11-27 (95,411 HEAD, 96,219 live; shorten DUE); 32,708 for `pa/CLAUDE.md` (→31.1k 2026-11-15 telegram-elimination brain sweep: mandated lesson landings on the pre-existing overage; shorten pass DUE, joins the vi one), the pa CLI subsystem brain — extracted 2026-09-15 to seven `docs/pa-*.md` topic files and linter-checked from the same day; →15.5k 2026-09-27 delivery-demux pointer; →24.8k 2026-10-27 capability row (cell lagged at 16k — corrected to the code); →27.3k 2026-11-03 plain-register + CI-cold-start + concurrent-hold invariant rows; →32,029 card-noise Fix C 2026-11-17; →32,708 gate repair 2026-11-23 (32,208 measured); →35,982 2026-11-27 push-gate self-heal (33,860 HEAD + pending hunk; shorten DUE); 13,345 for `projects/activity-data-sync` 2026-11-27 (12,845 measured) | extract to `docs/` or a subsystem file |
| On-demand topic file (`docs/*.md` and the private inventory files) — content a reader holds in mind while working | 12,000 chars | 16,000 chars | split along a natural fault line |
| `BACKLOG.md` (router over backlog/open-*.md) | — | 4,000 chars | it stopped being a router; re-split |
| `backlog/open-*.md` (per-section open-item files, drain-written) | — | 24,000 chars | glob-class, covers future sections; archive DONE items — the auto-archive is the real control |
| Auto-managed glob-derived inventory file (a private inventory file the `update-brain` skill rewrites wholesale from one `glob()` pattern) | 12,000 chars | 33,000 chars (63,000 for `inventory/pa-lib.md`: 35k 2026-09-15 sweep-seeded rows, →43k 2026-09-20 router-as-orchestrator, →46k 2026-09-22 rate-limit row + sweep; →48.8k 2026-09-26 phase-2 idle gate; →49.8k 2026-09-26 phase-5a integrations rows; →50.3k 2026-09-26 phase-3 git-cadence row; →51.5k 2026-09-26 phase-4 topic-registry/conversation-mint clauses; →52k 2026-09-26 bus-deliver rows; →56.5k 2026-09-28 channel wave W5 bot-mode + pairing-codes lib rows; →58k 2026-09-28 systemic-failure wave (7 mandatory lib rows); →60k 2026-09-28 same-wave follow-up (update-brain AUTO rows grew it to 58,576 overnight, ~850 chars/night); →63k 2026-09-29 approval-thread wave (6 new lib entries) + brain update closing the index gap for the landed wave; →17,071 named raise 2026-11-27 (16,571 measured); 34,500 for `inventory/telegram-bot.md` same wave — control-plane.ts module row) | see note below before splitting — raised stepwise 18k→33k (2026-08-30 → 2026-09-11: handover, AI-209, voice-inbox steering, and slots-governor waves; this row documents the code) |
| Router/index file (a file that replaced a monolith with pointers) | — | 4,000 chars | it stopped being a router; re-split |
| Evergreen audience-facing guide (the 9 evergreen `UPPERCASE.md` guides under `docs/`) | — | 24,000 chars | separate class from operational-detail docs |
| Job catalog (`docs/maintenance-jobs.md`) — one paragraph per declared job, grows monotonically | — | 72,892 chars | never-trim reference; raise per-job growth (29k→31k 2026-09-14, AI-239 retry paragraph) (raised 31k→32k 2026-09-15, agent-bus busDrainJob paragraph; →36k 2026-09-18; →40k 2026-09-22 rate-limit-interpreter paragraph; →42.5k 2026-09-25 phase-1 awareness prune jobs; →43.3k 2026-09-26 phase-2 idle gate; →44.3k 2026-09-26 phase-5a integrations-health; →45.5k 2026-09-26 phase-3 end-of-day-commit; →48k 2026-09-28 channel wave W5 bot-host expected-quiet paragraph; →48.6k 2026-09-28 approval-thread wave self-improver-review job row; →72,892 2026-11-14 telegram-elimination 69→64 recount + re-home rows — cell corrected from stale 48.6k, chain lived in docs-lint.ts) |
| `docs/ARCHITECTURE.md` — evergreen guide with its own ceiling (split from the knobs-catalog branch 2026-09-10) | — | 32,000 chars | raised 2026-09-04 (AI-179 WP-4, landed lock-renewal section); →32k 2026-09-28 channel wave W5 telegram-optional architecture paragraph |
| `docs/multi-session-protocol.md` — coordination protocol; rules accrue monotonically | — | 21,491 chars | raised 16k→17.5k 2026-09-15 after two trims in ~48h (d5161f2, ea103ad) — Rules 14-19, AI-243 claim-gate paragraph, waterfall-v2 tier wording are audited rule growth; →19k 2026-09-19 (Rule 21 bus-topology); →20.5k 2026-09-20 (Rule 22 shared-tree stash doctrine); →21,491 2026-11-23 push-gate repair (20,991 measured — post-Rule-22 accrual); splitting rules out of the protocol doc would orphan them from the enforcement section |
| `docs/self-improver-pipeline.md` — self-improver pipeline reference; sections accrue per mechanism change | — | 16,596 chars | NEW named row 2026-11-23 (push-gate repair): pipeline rows landed 16,096 past the 16,000 docs default — operational accrual, measured + 500 |
| `docs/model-router.md` — router contract; contract sections accrue per wave | — | 19,000 chars | named raise 2026-09-20 (router-metadata wave): the routing-metadata provenance section pushed it past the 16,000 docs default; →19k 2026-09-22 (router-as-orchestrator + rate-limit rows) — contract content, never a trim of a live contract line |
| `docs/connections.md` — dependency catalog; one contract row per connection | — | 39,908 chars | named raise 2026-09-22: the inbox-outputs wave's connection rows pushed it past the 16,000 docs default — contract accrual, same class as the catalogs; →20k 2026-09-24 (agyc un-demotion failover row + requeue-ladder dead-work-drop rows); →22k 2026-09-26 phase-4 fixed-taxonomy mint paragraph (cell lagged at 20k through the W1 21.5k raise); →33.5k 2026-09-28 channel wave W5 control-plane/pairing/bot-mode section (intermediate W2/W3/W4 raises lagged in this cell); →34.5k 2026-09-28 agy phone-reauth wave "Auth relogin auto-trigger" connection section; →39,908 2026-11-14 telegram-elimination (operator_output card-delivery wording + widget-reauth chokepoint rewrite landed 39,408, measured + 500) |
| `docs/pa-voice-inbox-bridge.md` — pa↔voice-inbox contract doc; contract rows accrue per wave | — | 21,000 chars | named raise 2026-09-28 channel wave W5: pair-mint-paths bullets landed 19,552 (intermediate 17.2k→19k raises lagged in this table) — contract content, never a trim of a live contract line; →21k 2026-09-28 approval-thread wave: the review decision-task-invariants bullet landed 20,122 — contract accrual, same raise-class |
| `docs/auth-broker.md` — broker contract doc; provider table + CLI surface accrue per wave | — | 21,000 chars | named raise 2026-09-28 (agy phone-reauth wave): provider-table agy/agyc split + six `CliAuthProfile` fields + Auto-trigger section, contract accrual 18k→21k — same raise-class as the other contract docs |
| Knobs catalog (`docs/CONFIGURATION.md`) — one row per shipped knob, grows monotonically with the code | — | 74,964 chars | documented raise-class (same as the job catalog): raise per-knob growth, trim nothing (24k→25k 2026-09-04 `PA_CDISK_*`; 39k 2026-09-17; 42k 2026-09-22 provenance-telemetry DAILY_MAIL_BRIEF_* rows; →45k 2026-09-26 phase-2 idle gate; →46.5k 2026-09-26 phase-3 git_workflow cadence rows; →47.5k 2026-09-26 phase-4 TopicsConfig section; →48.5k 2026-09-26 bus-delivery config rows; →54k 2026-09-28 channel wave W5 control-liveliness + conditional secrets rows; →56k 2026-09-28 systemic-failure wave SelfImproverConfig section; →65.8k profiles Phase-0 canonical-resolver + PA_MODEL_* + thread-brain rows lagged in this cell (2026-11-12); →71.6k profiles Phase-2 Profiles section 2026-11-14) |
| Census index (`inventory/placement-registry.md`) — every item exactly once, machine-checked | — | 161,416 chars | raise-class; splitting breaks the checker's single-file contract (→144k 2026-09-28 approval-thread wave — single-file contract, raise buys headroom toward the tracked split; →146k/146.5k 2026-09-30/10-02 urb rows; →147.5k/150.9k/151.4k/152.5k 2026-10-03..17; →154.6k/155.3k/156k 2026-10-30 cli-fleet + AI-264 + answer-completeness; →157k 2026-11-05 ws-push wave relay-WS-broker census row; →158.1k request-status chart row 2026-11-11; →159.6k profiles Phase-2 SPLIT census block 2026-11-14 — intermediate raises lagged in this cell; →161.4k operator-model-select N3c row 2026-11-14) |
| `docs/voice-inbox-config.md` — voice-inbox config reference; contract sections accrue per mechanism change | — | 18,466 chars | NEW named row 2026-11-18 (WP-16 cloud-gateway): the contract-2 gateway section (every key with type/default/validation + the no-owner rule) landed the file at 17,966 — measured + 500 per doctrine; previous named budget 16,648 (tw-wean deep-recheck item 3, wean + followups rows) |
| `docs/voice-inbox-operations.md` — launch/supervision ops doc; ops sections accrue per mechanism change | — | 25,725 chars | named raise 2026-11-05 (ws-push wave WP-F): change-fanout/nudge-loop + thread-status taxonomy sections landed 18,974 past the 16,000 docs default — audited ops accrual for the SSE→WS mechanism change; →20,668 2026-11-14 telegram-elimination (drain-ownership post-bot + engine-off suspension + frozen-state sections landed 20,168, measured + 500); →25,725 2026-11-18 WP-16 cloud-gateway (gateway/edge-trust/provisioning/DP-5 sections landed 25,225, measured + 500) |
| `docs/CONVENTIONS.md` (this file) — conventions accrue monotonically | — | 36,371 chars | raised 24k→27k 2026-09-14 (AI-242): protocol rule-split relocations + doctrine paragraphs; raised 27k→28k 2026-09-17 (WP-C5): jargon-gate paragraph; raised 28k→29k 2026-09-22: recording the same day's voice-inbox + CONFIGURATION raises in this table — same raise-class as the catalogs; →29.6k 2026-09-26 phase-3: recording the job-catalog/knobs-catalog/pa-lib raises in this table's cells; →30k 2026-09-26 phase-4: recording the fixed-taxonomy wave's raises; →31.5k 2026-09-28 channel wave W5: recording this wave's raises in this table's cells; →32k 2026-09-28 systemic-failure wave: recording this wave's raises in this table's cells; →33k 2026-09-28 approval-thread wave: recording this wave's budget raises in this table's cells; →33.5k 2026-11-03 live-lines wave: recording the vi 72k lag + 74.9k raise in this table's cells; →34.5k 2026-11-05 ws-push wave: inherited over (34,053 at HEAD) + the registry/ops-doc raise cells — conventions accrue monotonically; →36,371 2026-11-18 WP-16 (was already 645 over at 35,145; this wave's voice-inbox-config named row + ops/config raise cells landed 35,871, measured + 500); →36,968 2026-11-23 push-gate repair (this table's cells recorded the pa/vi/msp/sip raises, landing 36,468; measured + 500) |
| Append-only archive file (private archive shards) — looked up by ID, never read front to back | — | no hard ceiling | see note below |
| Completed-item lookup index (the internal completion index) — one row per archived item, grows monotonically with shipped work, never auto-loaded | 16,000 chars | 27,000 chars | raise this row rather than splitting or trimming — splitting breaks its "every item exactly once" contract, and a raise is net-positive where trimming already left rows mid-word (raised 21k→27k across 2026-09-04..08; three sub-1k raises in two weeks showed 1k steps too small) |
| Open-program body file (private backlog program bodies) — bodies lifted out of `BACKLOG.md`, looked up by ID | — | no hard ceiling | same class as the archives |

**Budget-pressure doctrine (operator directive 2026-09-03, after a six-trim night):**
modularize at natural fault lines proactively; raise documented ceilings for
monotonic-growth classes; **never trim the same file twice in a day — the second trim
triggers a contract-look, and the contract picks the response** (auto-managed glob-derived
→ raise; every-item-exactly-once index → raise; genuine prose/scope growth → split at the
fault line — never a blanket split, the two raise-classes are exactly where splitting does
silent damage); and the root of any index chain must stay auto-loaded. **A trim
removes verbosity, duplication, and iteration residue — never a rule, invariant,
gotcha, or anti-pattern warning; if a trim would lose a rule, that is a split,
not a trim** (operator directive 2026-09-03). When in doubt,
index — but doubt should first trigger a look at the file's contract. Enforced mechanically
by the docs-lint same-file-trim counter (`pa/src/lib/docs-lint.ts`, run via `pa docs-lint`
or the docs-crossref suite — second trim in 24h fails with this clause's ref).

**Per-wave brain-char allowance + the landing gate (AI-242, 2026-09-14).** Every wave
spec carries a `Brain-char allowance: ±<n> chars → <doc>` line for each budgeted doc it
grows, estimated before dispatch. `pa docs-lint [--] [paths]` is the same gate the
docs-crossref suite enforces at push time — run it scoped to a commit's paths before
landing (the `commit` skill does), or unscoped post-wave. A red run fails the landing:
relocate the overflow into a companion doc in the SAME wave (`COMPANION_DOCS` in
`pa/src/lib/docs-lint.ts` names the recognized destinations), or raise the ceiling in
that file — every non-default entry requires a recorded `since` + `justification`
(the docs-lint test rejects a bare bump), and the raise lands in the same commit as the
growth it clears. Precedent class: voice-inbox 12k→13k→15k→16k→19k→22k→24k→25k and telegram-bot
15k→17k→18k→19k (2026-09-14..15), content-verified.

**Jargon gate (Wave C WP-C5, AI-264, 2026-09-17).** Text marked user-facing by
`<!-- user-facing -->` … `<!-- /user-facing -->` HTML-comment fences is read by a
non-technical audience; it is scanned for operator jargon by the blocklist arm in
`pa/src/lib/docs-lint.ts` (the single lint implementation — every arm extends that
file). `pa docs-lint --jargon <file ...>` prints one `J1` finding per hit and exits 1
on any finding, 0 clean; agent-facing sections are exempt by construction. Extend the
lexicon only by spec amendment, never ad hoc.

**Note on the auto-managed inventory row**: this class exists because its size is bounded
by *how many source files a glob pattern matches*, not by narrative verbosity — splitting
one further means either minting another `glob()` pattern + marker pair (fragmenting
`~/.pa/skills/update-brain/skill.md`'s otherwise-simple 1-glob-to-1-file mapping into
content-based routing within a single directory) or shrinking per-entry descriptions
below what a "do not regress" invariant needs. Prefer raising this specific row's ceiling
again over either of those. The telegram-bot file inventory (2026-08-07, 37 entries across
`projects/telegram-bot/src/*.ts`) is the first file at this ceiling — if
`projects/telegram-bot/src/` keeps growing, the next natural fault line is pulling its
crash-recovery/delivery cluster (`orphan-reaper.ts`, `pending-dispatches.ts`,
`recovery-gate.ts`, `delivered-store.ts`, `dlq.ts`, `watermark.ts`, `health.ts`) into its
own reliability-side inventory file, at the cost of the routing complexity above.
Since 2026-09-11 this class is swept nightly by the `update-brain` skill running
`projects/pa-maintenance/scripts/inventory_seed.py --sweep` — that script's OWNERSHIP map
is the single glob→destination mapping source, and orphaned markers or router drift
surface as nightly findings, not silent staleness.

**Note on the archive-file row**: the private archive shards hold completed `BACKLOG.md`
items verbatim, by design (the 2026-08-07 dedupe pass exists specifically because a prior
half-archived state had already lost the discipline of "one full body, one place" —
shrinking these bodies to fit a budget would reintroduce that same failure mode). Their
size tracks how much work shipped in that window, not anything a reader holds in mind —
nobody reads an archive front to back, they jump to one `#### [AI-nnn]` id via
the internal completion index. Splitting one further is fine when it falls on a natural
date/cluster boundary (and the resulting file stays a coherent era, not an arbitrary char
count), but never split PURELY to hit a number — that would separate cross-referenced
items (e.g. the crash-survival cluster AI-095/096/097/099) that must stay findable
together. The 2026-06-07 archive shard (31.7K, dominated by 4 large incident
write-ups) is the first file to test this judgment and was deliberately left unsplit.

Anthropic's own qualitative test (`code.claude.com/docs/en/best-practices`) is the
underlying rule the numbers exist to approximate: *"For each line ask: would removing
this cause Claude to make mistakes? If not, cut it. Bloated CLAUDE.md files cause Claude
to ignore your actual instructions."* Include: bash commands Claude can't guess, code
style differing from defaults, testing instructions, repo etiquette, project-specific
architectural decisions, dev-environment quirks, non-obvious gotchas. Exclude: anything
derivable from reading code, standard conventions, detailed API docs (link instead),
information that changes frequently, long tutorials, file-by-file descriptions,
self-evident practices.

**(b) Three mechanisms, and when each applies:**
1. **Directory-scoped `CLAUDE.md`** — native to Claude Code, automatic, no code needed:
   a directory's own `CLAUDE.md` auto-loads whenever Claude reads a file in that
   directory (root `CLAUDE.md` always loads; parent-directory `CLAUDE.md` files load with
   it in a monorepo). Use for content genuinely scoped to one subsystem/directory that
   should fire *proactively* whenever anyone works there. Precedents:
   `projects/activity-data-sync/CLAUDE.md`, `projects/travel-planner/CLAUDE.md`, and
   `projects/telegram-bot/CLAUDE.md`.
2. **A plain `docs/*.md` / `inventory/*.md` / `backlog/*.md` file plus a prose pointer**
   ("Read X before touching Y") — on-demand, manual, read only when an agent follows the
   pointer. Use for cross-cutting content, or content needed only for specific rare
   operations.
3. **`@path/to/import` syntax — almost never.** It *eagerly inlines* the target file's
   full content into every session that loads the importing file, which is the opposite
   of size reduction. Only legitimate for content that genuinely must load every session
   but is factored out purely for maintainability. Do not "optimize" a prose pointer into
   an `@import` — that silently re-bloats the auto-loaded budget the pointer exists to
   avoid.

**(c) Tree-depth rule.** Max depth 2 below repo root (`docs/<topic>.md`,
`inventory/<area>.md`, `backlog/<area>.md`). Only go to `docs/<subsystem>/<topic>.md` when
a single flat directory would exceed 8 *operational-detail* files — the 9 evergreen
`UPPERCASE.md` guides are a permanent flat exception and don't count toward that trigger.
Never create a directory solely to host a `CLAUDE.md` — only attach one to a directory
that already exists for code reasons.

**(d) Private/public constraint.** There are two repos (authority: [placement.md](placement.md)): the framework repo is
published, the profile data repo is private. Anything under `docs/` of the framework repo is
public. Private-only extracted content (e.g. split out of `FILE_INVENTORY.md` or
`BACKLOG.md`) belongs in the profile data repo, never under `docs/`.

**(e) Naming.** Root/auto-loaded brain files: `UPPERCASE.md`. Evergreen audience-facing
`docs/` guides: `UPPERCASE.md`. Extracted operational-detail files: `lowercase-hyphen.md`
with H1 `# <Title> — operational detail`. Split sub-files of a router: `<area>-<slug>.md`
inside the router's own new directory.

## Naming conventions

### Patterns auto-gitignored at repo root

These never live at the root and are caught by `.gitignore`:

| Pattern | Caught by | Right home |
|---|---|---|
| `/*.{pdf,jpg,jpeg,png,gif}` | external imports | `~/Documents/personal-imports/<date>/` or `<project>/data/exports/` |
| `/*.{db,csv,xlsx,docx}` | data files | `<project>/data/` |
| `/*_email_*.txt`, `/*_export_*.*` | email/data exports | `<project>/data/exports/` |
| `/*turns*.{json,jsonl,txt}` | conversation analyses | `<project>/data/exports/` or scratch |
| `/analyze_*.py`, `/check_*.py`, `/find_*.py` | ad-hoc scripts | `scratch/` or `<project>/scripts/` |
| `/fetch_*.py`, `/search_*.py`, `/extract_*.py` | ad-hoc fetchers | `scratch/` or `<project>/scripts/` |
| `/notes-actions.md`, `/notes-preferences.md`, etc. | External knowledge-base files | `<your-kb-root>/` (outside the repo) |
| `/message_to_user.md`, `/output.json`, `/output.md`, `/skill_proposals.json`, `/error_log.txt`, `/oracle_output.txt`, `**/glm-[0-9]*` | LLM worker "going agentic" — writes its response (or its error) to a file at cwd instead of returning text; `glm-*` is zclaude naming the file after its own model (glm-4.7, glm-5.2[1m]), in whatever subdir its cwd was | delete; not a real output path for any script (confirmed via full-repo grep) |

The last row keeps growing because the failure mode keeps resurfacing under new filenames — `/output.md` and `/error_log.txt` were added on 2026-07-21, `/oracle_output.txt` on 2026-08-08 (the `oracle` skill's step-1 script prints raw profile+briefing data to stdout by design; the worker dumped it to a file instead of returning synthesized text), and `**/glm-[0-9]*` on 2026-08-13 (zclaude's model-named dumps, root AND subdirs — the first instance that is a glob, not a fixed filename, since the name tracks whatever model zclaude runs). When you find a new one, add it to `.gitignore`, this table, and the private brain's hygiene section in the same edit. A partial update is how the pattern list falls behind reality.

### Patterns auto-gitignored everywhere (any depth)

| Pattern | Caught by | Reason |
|---|---|---|
| `**/scratch/` | repo + per-project scratch | WIP — never tracked |
| `**/temp_*.{py,json,md,txt}` | temp-prefixed artifacts | one-off, should be in scratch |
| `**/debug_*.{py,log}`, `**/*-debug.log` | debug outputs | transient |
| `**/test_repro.*` | repro scripts | session-local |
| `**/data/{raw,processed,exports}/` | project data dirs | per-project external data |
| `projects/<x>/data/*.json` holding personal, regenerable data (e.g. a contact directory cache) | per-project personal data cache | never versioned — personal data is regenerable from its external source, and the private repo's no-history-rewrite policy would make one accidental commit permanent; ignored by explicit-file entries in all four ignore homes |
| `**/__pycache__/`, `**/venv/`, `**/.venv/` | Python build/env | universal |
| `**/node_modules/`, `**/dist/`, `**/*.tsbuildinfo` | Node build/env | universal |

## Generated / runtime files — decision tree

For any file the system *generates* during daily working (as opposed to files
a human or agent authors as work product), ask three questions — they fully
determine its handling:

1. **Is it regenerable?** (external source of truth exists — an API, an
   import, a re-runnable computation)
2. **Who must read it?** (only pa/Python/Bot code — which can read any path —
   vs. sandboxed worker CLIs, which effectively read only the repo tree)
3. **Is it state or cache?** (appended-to/mutated as living state, vs a
   rebuildable snapshot)

| Answers | Handling | Examples |
|---|---|---|
| regenerable + pa-only readers | `~/.pa/` (runtime home) | `worker-capabilities.json`, profile.json |
| regenerable + **worker CLI readers** | in-tree `data/` + **explicit-file** ignore in ALL THREE ignore homes (`.gitignore`, this file's table, root CLAUDE.md) — same change that introduces the writer | a per-project personal data cache (e.g. `data/contacts.json`) |
| living state, cross-process readers | `~/.pa/` ALWAYS — never the tree (a mutating tracked file dirties the tree on every write and trips clean-worktree floors like the code-fixer's) | `pending-dispatches.json`, `worker-pids/`, topic states, DLQ |
| per-run personal artifacts | in-repo path + explicit ignore (delivery convenience beats relocation) | `daily-mail-brief/emails.json`, `data/alerts_sent.jsonl` |
| NOT regenerable + personal (primary data) | outside the repo (`~/Documents/personal-imports/`, or `~/.pa/` + secrets-backup coverage) — the private repo MAY hold personal data, but only as a deliberate hand-made commit, never via an auto-commit sweep | contact exports, statements, ID scans |
| agent-authored judgment/work product | tracked normally (private repo; personal data acceptable) | `master-sheet.md`, plan files |

Two hard rules that close the incident class (derived 2026-08-15, the
contacts.json sweep):

- **The ignore entry ships with the writer.** Any change that introduces a
  generated file's write path adds its ignore entry in the same change — the
  `commit` skill's survey and the nightly `update-brain` sweep treat
  untracked-but-unignored files as pending work, which is exactly how an
  accidental personal-data commit happens.
- **Prefer explicit file paths over broad directory globs in ignore
  patterns.** The `**/data/{raw,processed,exports}/` convention did not cover
  files directly in `data/` — broad globs create false confidence; an exact
  path cannot drift.
- If a sweep already captured personal data and the commit is **local-only**,
  the sanctioned remedy is a surgical pre-push rebase (the repo's no-rewrite
  policy's one exception — see memory `project_session_2026_08_15_lessons`);
  after push, it is permanent by policy, so the two rules above are the real
  defense.

## The `scratch/` directory

A gitignored directory at the repo root for WIP, ad-hoc analyses, and throwaway scripts. See `scratch/README.md` for full rules.

**Promotion path**: if a scratch script proves useful and gets reused, promote it to either:
- `pa/scripts/<name>.py` — if generically useful
- `projects/<x>/scripts/<name>.py` — if domain-specific
- `examples/skills/<name>/` — if a publicly-shareable skill

If you never use it again, delete it.

## Where personal data lives

**Never at repo root.** Personal documents (medical, financial, family), photos, identity scans, and personal email exports all live outside the repo:

```
~/Documents/personal-imports/<YYYY-MM-DD>/
├── personal-docs/         ← PDFs, medical reports, payslips, etc.
├── email-exports/         ← *_email_*.txt files dumped by Gmail fetchers
├── conversation-analyses/ ← turns_*.json and similar dumps
└── kb-snapshots/          ← misplaced Ecosystem KB copies (reconcile with KB)
```

This keeps the working tree small and prevents personal data from leaking into either repo.

## How to add new content (decision tree)

When you create a new file:

1. **Is it framework code (CLI, worker, lib, bot)?** → `pa/src/` or `projects/telegram-bot/src/`
2. **Is it a project-specific feature?** → `projects/<x>/scripts/` (existing project) or `projects/<new-name>/` (new project)
3. **Is it a sample template for public users?** → `examples/skills/<name>/`
4. **Is it framework documentation?** → `docs/`
5. **Is it WIP / throwaway?** → `scratch/`
6. **Is it personal data?** → `~/Documents/personal-imports/<date>/`
7. **Is it user runtime state?** → `~/.pa/` (outside repo)
8. **Is it a one-off Ecosystem KB note?** → your KB root (outside repo)

If none of these fit, you're probably creating something that shouldn't exist. Reconsider.

## Enforcement

- **`.gitignore`** catches most patterns automatically — `git add` won't include them.
- **`pa health`** doesn't yet check for repo-root hygiene; consider a future check.
- **AI agents** editing the codebase consult `CLAUDE.md` § "Repository hygiene" for the rule set; new files land in their proper home by default.
- **AI-agent entrypoints** should converge on `CLAUDE.md`; if `AGENTS.md` or `GEMINI.md` drift from it, fix the aliasing rather than maintaining parallel prose.

## Merging to `main` (2026-07-23)

`main` is a protected branch: `required_status_checks` (all 3 CI platforms +
the PII scan) plus `enforce_admins: true`. A direct `git push origin main`
is rejected outright, for the repo owner too — every change, however small,
goes through a branch + PR that must show all checks green before it can
merge. This closes the gap where CI and the PII scan were only ever
*reporting* status after a push had already landed, not actually gating it.

## When to update these conventions

Whenever a NEW class of file recurs (e.g., a new export format starts landing at root), add it to the appropriate `.gitignore` pattern + this doc + `CLAUDE.md`. Don't accept "we'll just remember to put it in the right place" — encode it. The same applies to brain-file organization: if the § "Brain-file organization" size budgets or mechanism choices stop fitting reality, update that section rather than letting a new ad-hoc pattern grow unencoded next to it.

## See also

- `scratch/README.md` — scratch directory rules
- `CLAUDE.md` § "Repository hygiene" — agent-facing rules (private brain)
- `docs/ARCHITECTURE.md` — broader framework design
- `.gitignore` — actual enforcement; [placement.md](placement.md) — which of the two repos a file belongs in
- § "Brain-file organization" above — size budgets and the directory-`CLAUDE.md` /
  `docs/*.md` / `@import` mechanism choice
