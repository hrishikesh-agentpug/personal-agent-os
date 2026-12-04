# Integrations (`pa integration`)

An integration packages a capability that talks to an outside service as a versioned repository: a manifest, a skill, a health check, and an adapter boundary. The `pa integration` command family installs packages from a catalog at pinned commits, keeps them healthy, and discloses them to workers in three tiers — so reusing one is always cheaper than rebuilding it.

## What an integration is

Every integration has two halves. The **catalog entry** is a short markdown file whose frontmatter carries the package's manifest plus a `repo:` URL and a 40-hex `ref:` pin; its body (at most 20 lines) says what the package provides and where its instructions live. The **package repository** holds the actual code, and `pa integration add` clones it at the pinned commit, adapts it to the machine, health-checks it, and installs its skill.

Disclosure is three-tiered, and nothing loads a package body on every call. Tier 0 is a one-line pointer in a worker's standing instructions. Tier 1 is a roster line and a per-integration skill stub — names and one-liners only. Tier 2 is `pa integration show`, which prints details or full instructions on demand.

## The catalog

The public catalog is the tracked directory `pa/integrations/catalog/`; one `<name>.md` per entry, `README.md` skipped. An entry file looks like:

```markdown
---
schema: 1
name: <integration name>
when_to_use: <one line, 20-160 characters>
visibility: public            # or private
placement_tier: 2             # 1..4
tos_review: "<one line, at most 300 characters>"
secrets: []                   # secret NAMES only
requires: ["bin:python3|python"]
health:
  command: ["{python}", "src/health.py"]
  timeout_s: 30
skill:
  name: <skill name>
  path: skill/skill.md
adapt: dispatch               # or none
repo: <where to clone from>
ref: <40-hex commit id — the pin>
---
<body: at most 20 lines of markdown>
```

A public entry is validated, and the committed-catalog test enforces all of it. The file name must equal `name`, `ref` must be a full 40-hex commit id, and a public `repo` must be an https URL without credentials. `visibility` must be `public`, `placement_tier` must be 1 or 2, and `tos_review` must not start with `pending`. No operator identifier may appear in the entry. Any secret-shaped value anywhere in the file refuses it.

A second, **private overlay** directory merges on top: same entry format, but `repo` may also be an ssh URL or a local path. The overlay is never mirrored to the public tree, and `PA_INTEGRATIONS_OVERLAY_DIR` overrides its location. An overlay entry whose name matches a public entry replaces it entirely and reports the non-fatal problem `overlay-replaces-public`. Invalid files are skipped and reported, never fatal to the rest of the catalog.

## The package contract

| Path (package root) | Tracked | Role |
|---|---|---|
| `manifest.yaml` | yes | authoritative metadata (table below) |
| `INTEGRATION.md` | yes | instructions for people and the adaptation dispatch |
| `README.md` | yes | human-facing overview |
| `skill/skill.md` | yes | the pa skill the installer composes (`skill.path`) |
| `src/`, `tests/` | yes | reference implementation and the package's own tests |
| `adapter/README.md` | yes | the only tracked file under `adapter/` |
| `adapter/*` otherwise | no | written only by the adaptation dispatch |
| `data/README.md`, `data/*.example.*` | yes | examples of runtime data |
| `data/*` otherwise | no | user data; survives `update`, retained by `remove` |

The manifest fields and their rules:

- `schema` must be `1`; `name` is a lowercase slug of 2–32 characters.
- `when_to_use` is one line of 20–160 characters; `tos_review` one non-empty line of at most 300.
- `visibility` is `public` or `private`; `placement_tier` is 1–4.
- `secrets` is a list of secret NAMES, never values.
- `requires` is a list of `bin:<cmd>[|<cmd>...]` and/or `integration:<name>` entries.
- `health.command` is a non-empty list whose first item is `{python}` or a bare command name; `health.timeout_s` is optional, 1–120.
- `skill.name` is a lowercase slug; `skill.path` is a relative `.md` path inside the package.
- `adapt` is `none` or `dispatch`.

Validation refuses the whole file on any violation, and lists every error.

`INTEGRATION.md` carries fixed `## ` headings: `What it does`, `Requirements`, `Adaptation`, `Health check`, `Data`, `Secrets`. A package with `adapt: dispatch` must have the `## Adaptation` section — the installer refuses the install without it.

**Secrets** are declared by name and must exist in `~/.pa/secrets.env`. The health command's environment gets exactly the declared names loaded; a missing one degrades the result with `missing secret <NAME>` and the command is not spawned. Secret values are never logged, never written to the install record, and never placed in a prompt.

**Health check**: the manifest's `health.command` runs with `{python}` resolved, cwd the package directory, and a 30-second default timeout (1–120 configurable), with no shell. Exit 0 means healthy (the first stdout line becomes the detail); non-zero, a timeout, or a spawn failure means degraded with a specific detail. `add`, `update`, `check` and the daily job run it; `pa doctor` never does.

**The `adapter/` write boundary**: only the adaptation dispatch writes under `adapter/`, which is where machine-specific configuration lives. After every dispatch the boundary is verified two ways — a git status scan (any change outside `adapter/` and `data/` is a violation) and a sha256 map of `data/` (any added, removed or changed file is a violation). A violation is reverted in full, recorded as a failed adaptation, and listed with up to five offending paths. Writes **outside** the package folder are not detected; that is the boundary's documented limit.

**Data and retention**: everything under `data/` is user state. `update` leaves it untouched; `remove` moves it to a retained store (except examples) and tells you where; a later `add` restores it.

## Commands

| Verb | What it does | Exit codes |
|---|---|---|
| `list [--json]` | Catalog with install state (`healthy` / `unhealthy` / `installable` / `orphaned`), then any catalog problems | 0 |
| `show <name> [--skill] [--json]` | Entry details; `--skill` prints the installed skill's instructions | 0; 1 unknown/not installed |
| `add <name> [--no-adapt]` | Clone the pinned package, adapt it to this machine, health-check it, install its skill | 0 healthy; 1 refused; 3 unhealthy |
| `update <name>\|--all [--adapt]` | Move to the catalog's current pin (keeps `adapter/` and `data/`) | 0 / 1 / 3 |
| `check [<name>]` | Run health checks now; prints one line per integration | 0 all healthy; 1 otherwise |
| `remove <name> [--force]` | Uninstall; dependent integrations refuse unless `--force`; data is kept for a later re-add | 0; 1 |
| `sync` | Refresh the `pa-<name>` skill stubs | 0 |

A refusal never throws: a scheduled skill whose integration is missing gets a recorded failed run with the fix in the message, so normal failure backoff applies.

## Pins and the install record

The **pin** is the `ref` in the catalog entry. It moves only by a commit to that entry file — no command follows a branch, and `update` moves an installed package to the entry's current pin. `pa integration check` says nothing about a moved pin; `list` shows it.

The install record is `~/.pa/integrations/installed.json`, one record per integration: `name`, `repo`, `ref`, `origin` (public catalog or overlay), `installedAt`/`updatedAt`, `skill` (name, path, sha256 of the composed file), `adapt` (mode, status, timestamp, detail), `health` (status, checkedAt, detail, consecutiveFailures), and `warnings`. Warning strings: `adapt-failed`, `adapt-boundary-violation`, `source-modified: <paths>`, `catalog-drift: <fields>`, `not-in-catalog`, `skill-modified`, `skill-missing`. Every check re-derives them, so a drifted or hand-edited package is visible the next morning.

## Discovery

**Tier 0 — pointers.** A `pa run` dispatch's standing block ends with: "Before building a capability, check what exists: `pa integration list`." Interactive CLIs get the pointer through the stub descriptions below.

**Tier 1 — roster and stubs.** The `pa run` skill roster renders integration lines FIRST, inside a 600-character slice of the same 1,500-character roster budget: installed integrations appear under their installed skill name with a `use: pa integration show <name> --skill` (or `unavailable: pa integration check <name>`) suffix, installable ones as `<when_to_use> (installable: pa integration add <name>)`, with an overflow line when they do not fit.

`pa integration sync` (also run by `add`/`update`/`remove` and the daily job) writes one skill stub per catalog entry to `<repoRoot>/.claude/skills/pa-<name>/SKILL.md` — project-level, not the user-level skills dir, because claude-sync ships user-level skills to its settings repo and the link-shared public_share folder — carrying the marker `<!-- pa-integration-stub: <name> -->`. Stub descriptions share a 1,500-character budget; entries past it are skipped, and a user-owned directory in the way is never overwritten. Stubs are registered in the coexistence registry as created-file rows, so `pa coexistence restore` removes them cleanly. The CLI-mirror parity script discovers stubs by their marker at run time — the static mirror allowlist is untouched — so other CLIs pick the stubs up at their next settings sync.

**Tier 2 — on demand.** `pa integration show <name>` prints the entry (visibility, repo, pin, requires, secrets, body) plus install details; `--skill` prints the installed skill's full instructions.

**Duplicate signpost.** The daily-recon job's duplicate detector compares new `projects/<x>` directories against catalog entries (name and README token overlap) and files a duplicate-work signpost when a rebuild looks likely.

## Health and alerts

The daily `integrations-health` maintenance job runs the full check on every installed integration — its health command, source drift, catalog drift, and skill edits — and records the results in `installed.json`. Each unhealthy integration pages once, under the alert family `integration-unhealthy:<name>`, and the job refreshes stubs so degraded integrations say so in every roster. `pa doctor` renders one `integ` row per installed integration from the RECORDED health only; it never spawns package code. Live checks are `pa integration check` and the daily job.

## Knobs

| Knob | Default | Meaning |
|---|---|---|
| `PA_INTEGRATIONS_CATALOG_DIR` | `<repo>/pa/integrations/catalog` | public catalog directory |
| `PA_INTEGRATIONS_OVERLAY_DIR` | a private overlay directory inside the repository, never mirrored | private overlay directory |
| `PA_CLAUDE_SKILLS_DIR` | `<repoRoot>/.claude/skills` | parent of the `pa-<name>` stubs |
| `PA_INTEGRATION_STUBS` | unset (on) | `0` = no stubs are written or removed |

<!-- Operational switch kept on purpose (operator 2026-12-01): PA_INTEGRATION_STUBS. Only rollout safety switches are retired. -->

## Limitations

Writes outside the package folder are not detected; edits inside the pa repository are attributed by the normal dispatch window, everything else is unobserved. Pins move only by a catalog-entry commit, and nothing updates packages automatically — `update --all` is explicit. The adaptation dispatch spends one worker call per install (bounded at 900 seconds) and writes only `adapter/`.

## Private-deployment notes (extracted from pa/CLAUDE.md, 2026-10-14)

- Catalog: since WP-Z 2026-09-26 the whatsapp entry lives in the public catalog and points at its own repo `github.com/coderexpert123/pa-integration-whatsapp`; the private overlay `inventory/integrations-private/` is retired — legacy `projects/whatsapp-drafts` deleted with it.
- Stubs are `created-file` coexistence rows at the PROJECT-level `<repoRoot>/.claude/skills` (moved from user-level 2026-09-26 — claude-sync ships user-level skills to its settings repo and the link-shared public_share folder; stubs are repo-scoped like every project skill).
- The tier-1 index is `listIndexEntries`; tests pin the catalog/overlay/stub dirs through the preload env.
- Gotcha (WP-Z): gate the google-adaptation python suite on a CLEAN extraction, never the installed dir — the real adapter/config.json beats the tests' scrubbed env candidates.
