# Onboarding a new CLI to the Personal Assistant

One command onboards a new agent CLI (call it `foo`) into the bus, dispatch,
router, doctor and brain layers: `pa cli add foo`. The command writes a
manifest at `<PA_HOME>/cli-fleet/foo.json`; every identity reader below
consults that manifest, so no source file is edited for a typical CLI. The
failure mode this doc exists to prevent is a CLI that runs but is invisible
to the bus because a provider-identity surface was missed (AI-261 class of
bug).

## How it works

Run `pa cli add foo`. It writes an answers template and exits 2. Fill every
value, then re-run `pa cli add foo --answers <file>`. The command validates
the answers, writes the manifest and generates the artifacts listed in the
table. `pa cli remove foo` reverses the generated edits; hook and MCP edits
also reverse through `pa coexistence restore`.

Every reader fails open. A missing directory, a corrupt file or an off-schema
manifest is skipped silently, and the reader behaves exactly as it did before
manifests existed.

## Manifest keys to readers

| Section | Manifest key | Reader that consumes it |
|---|---|---|
| A. Provider identity | `env_marker` | `detectBusProvider()` in `pa/src/lib/bus-queue.ts`, before the `'cli'` fallback |
| A. Provider identity | `host_images` | `providerHostImage()` in `bus-queue.ts` and `pa/scripts/hooks/_host_pid.py` |
| B. Hook wiring | `hook_events.tool`, `stop`, `payload_shape` | hook entries generated into the CLI's settings file |
| B. Hook wiring | `hook_events.edit_tools` (optional) | `EDIT_TOOLS` in `pa/scripts/hooks/_observations.py` |
| C. Worker dispatch | `binary`, `input_mode`, `output_format`, `rate_limit_patterns`, `auth_patterns`, `reset_parser` | the generated `workers:` block in `~/.pa/config.yaml` |
| D. MCP | `mcp` | the CLI's own MCP registration, run by the command |
| E. Brain parity | `agents_md` | `<PA_HOME>/cli-parity-targets.json`, read by `pa/scripts/sync_cli_parity.py` |
| F. Docs | `name` | rows in the workers guide and the debugging guide |
| G. Router, doctor, delivery | `router`, `priority`, `tunables`, `delivery` | router table rows, the doctor probe list (config `workers:` names) and the bus delivery arm |

## A. Provider identity

`env_marker` is an ambient environment variable that names the CLI, or an
empty string when the CLI has none. `host_images` lists the executable
basenames of the CLI process; they are matched against the first token of
each ancestor's command line, never against arguments. A CLI that launches
through node or a shim with no recognizable image sets an empty list, and
the legacy registry-ancestor match covers it.

Two surfaces stay in code because they are not manifest data. The three hook
scripts (`bus-inject-claude.py`, `bus-inject-gemini.py`, `bus-session-start.py`)
resolve the provider from the `PA_WORKER=foo` stamp in the hook command, which
is the authoritative signal. Ambient detection is only the fallback. A CLI
whose marker must outrank another CLI's inherited marker still needs an edit
to the `detectBusProvider()` chain; that case escalates to the orchestrator.

## B. Hook wiring: discover the schema, then wire three points

Every CLI's hook contract differs on three axes: **event names**, **payload
fields** (`session_id`? `hook_event_name`?), and **the response shape**
(`hookSpecificOutput.additionalContext` is the Claude/agy/Devin contract;
verify `foo`'s). The command generates the entries; the manifest records the
event names you discovered.

1. `SessionStart`-equivalent goes to `bus-session-start.py`, which registers
   identity and reports the roster.
2. The tool event goes to `bus-inject-claude.py`, which injects the pending
   message count. **If `foo` has no post-tool event, use its pre-tool
   event.** The count is one call early, which is fine (Devin precedent).

   Scope the matcher to activity-representative tools only (about 400 ms of
   Python startup per fire). The same event publishes awareness: the hook
   needs `tool_name` and `tool_input` with the path under `file_path`,
   `path`, `notebook_path` or `filePath`. List the CLI's edit-tool names in
   `hook_events.edit_tools`.
3. The turn-end event (`Stop`, `AfterAgent` or equivalent) goes to
   `bus-inject-claude.py`, which peeks and injects the oldest undelivered
   envelope.

Two hard requirements, learned live:

- **`PA_HOOK_EVENT=<event>` in every command.** If `foo` does not stamp
  `hook_event_name` in payloads, the injector cannot tell Stop from a tool
  event. The env var is the deterministic override the script reads first.
- **Never replace existing hooks.** Append beside safety and audio entries.

Verify dispatch live, not just config load — the agy 1.2.4 lesson: it
loads `hooks.json`, logs `loaded N named hooks`, then dispatches nothing.
So: read
the real event vocabulary off the binary (`grep -aoE "Name1|Name2|…"
<binary>` — event enums like `HOOK_STOP`/`HOOK_ON_SESSION_END` may not
appear as bare literals), then run a live session with a probe hook that
appends `$event :: $stdin` to a file per event. A registry entry / probe
line is the only proof dispatch happens; synthetic stdin tests only prove
the script contract.

If `foo` has no context-injecting hook surface at all (Codex: `notify`
programs only, output never reaches the model), set `delivery.arm` to
`drain-only` and document the limitation in the bus protocol doc (`bus.md`
in `pa/docs/`). Rely on the drain and manual `pa bus inbox` or `bus_wait`.

## C. Worker dispatch (only if `foo` is a `pa run` worker)

The command splices the `workers:` block into `~/.pa/config.yaml` from the
manifest. Two items remain manual when the CLI needs them. First, a
`pa/src/rate-limits-foo.ts` parser registered in the rate-limit router
(source name `foo-text` convention); headless failover depends on it, and
`reset_parser` names an existing parser when one fits.

Second, a failover
wrapper (`~/.local/bin/foo-failover.cmd` convention) when the CLI has no
native retry. Its stderr markers must never contain "rate limit" or "quota",
or the parser flags successful failovers (devin.cmd precedent). PA-spawned
workers no-op in the hooks automatically (`PA_WORKER_DISPATCH_ID`); verify
the env arrives.

## D. MCP

The command registers `pa-mcp` through `foo`'s MCP mechanism (`foo mcp add
--scope user` or its config JSON) using the manifest `mcp.command`. Headless
workers get bus tools through this, not hooks. Playwright registers per the
WORKERS_GUIDE onboarding rule.

## D2. Coexistence — registry-and-restore (Wave C WP-C2)

Every in-place edit pa makes to an existing CLI's config goes through
`pa/src/lib/coexistence.ts`: snapshot the pre-edit bytes, then apply ADDITIVE
keys only — an existing user key never gets overwritten
(`KeyCollisionError` routes to the ask flow). Reversal: `pa coexistence
restore <id>` / `pa coexistence restore --all`; visibility: `pa coexistence
list` and the `pa doctor` `coexistence` block. Per-CLI surface rows (evidence:
cli-onboarding §B + MEMORY worker rows; no CLI here documents a config-dir
override, so all rows are registry-and-restore):

| CLI | Config surface touched | Isolation |
|---|---|---|
| claude | `~/.claude/settings.json` (+ `settings.local.json` if present) — hooks appended BESIDE existing entries, never replaced | registry-and-restore (only in-place hook-dir surface documented in §B) |
| codex | user-level codex MCP config, around the official `codex mcp add --scope user` | registry-and-restore (hook row: N/A — notify-programs only, documented limitation in §B) |
| opencode | `~/.config/opencode/opencode.jsonc` (or the CLI's reported user config path), flat `mcp` map via canonical `pa mcp serve` | registry-and-restore, JSONC key-level (hook/bus wiring row: OPEN — see below) |
| devin | `%APPDATA%\devin\mcp_config.json` / `~/.config/devin/`, around `devin mcp add --scope user` | registry-and-restore; best-effort per D7 — attempt, report, never gate |

OPEN item (decision rule, do not block): opencode bus plugin for public
installs — plugin-dir injection evidence exists only as an operator-local
global-dir copy, not in §B. Filed as a backlog signpost; v1 ships MCP-only
for opencode. agy/zclaude/kgzclaude/kgqclaude are operator-private shims/endpoints —
no public coexistence rows.

## E. Brain and skills parity

The command appends a row `{name, agents_md, notes_heading}` to
`<PA_HOME>/cli-parity-targets.json`. `sync_cli_parity.py` registers each row
as a target beside the hardcoded `TARGETS`, so `--check foo` and `--apply foo`
work with no code edit. The notes heading is where the CLI-PARITY block lands
when the target has no markers yet. Hardcoded code targets keep their own
eight-place rule and always win a name clash.

Check `SKILL_MIRROR_ALLOWLIST` and `TARGET_SKILL_EXCLUDES` so a mirrored
skill does not shadow a native `foo` command. Integration skill stubs
(`pa-<name>` directories carrying the `pa-integration-stub` marker) are
discovered at run time, never added to the allowlist. A CLI with its own
skills directory gets them through a mirror target. A `foo-sync` script in
`~/.local/bin/` follows the devin-sync convention; the command generates the
wrapper.

## F. Docs

The command adds the rows below; confirm they landed.

1. `bus.md` under `pa/docs/`: the installed-hook-wiring section (event
   names, matcher, detection env, limitations). This one is manual.
2. `docs/WORKERS_GUIDE.md`: worker row and MCP-onboarding confirmation.
3. `docs/DEBUGGING.md`: `foo`'s transcript locations and resume semantics.
4. `AGENTS.md`: a `foo` worker bullet beside the Devin CLI bullet.

## G. Router, doctor, quota, delivery

Without this section `foo` runs but the router never ranks it, `pa doctor`
never probes it and its quota state never exists.

1. **Model-router rows.** With `router: true` the command generates the
   `standard` and `quick_lookup` table rows and the effort-projection row
   from `tunables` and `priority`. Add a `cost_tier.rules` row by hand if
   `foo` needs a demote or ban posture.
2. **Doctor probe.** `pa doctor` probes the config `workers:` names in
   config order, so the generated block puts `foo` in the report. With no
   workers in config it falls back to the historic four.
3. **Quota state.** `~/.pa/quota-state/` holds one file per worker. If `foo`
   exposes a usage endpoint, add its poller to the routing-policy cycle
   (`pa/src/lib/model-router/policy/`). If not, record that in the
   WORKERS_GUIDE row so nobody waits for a quota line that will never come.
4. **Bus delivery arm.** `delivery.arm` is one of `http-post`,
   `claude-pipe`, `hook-event`, `drain-only`. Opencode precedent: live push
   needs a real HTTP listener (`listener_flag: "--port 0"`). Document
   drain-only limits in the section B note.

The one manual step the command cannot do is the live-session bus proof in
the smoke test below.

## Smoke test before declaring done

1. Interactive `foo` session in this repo → `pa bus registry` shows
   `foo@<repo>#<n>` with a **live pid** (not the hook-runner's).
2. `pa bus whoami` inside the session's shell returns exactly that address.
3. Send a message to it → the tool-event fire injects the pending count;
   the turn-end fire injects the body; `pa bus inbox` marks it read.
4. `pa run --worker foo` dispatch → rate-limit parser recognizes a real
   limit; no phantom `claude@`/`cli@` registration appears.
5. `pa doctor` shows a `foo` workers row, and a routed turn's shadow line
   names `foo` as a ranked candidate.
