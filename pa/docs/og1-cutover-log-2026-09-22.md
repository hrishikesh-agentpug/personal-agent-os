# OG-1 cutover log — claude client, 2026-09-22

Operator go: "go ahead with all 5" (2026-09-22). Executed per spec
`2026-09-19-jev-browser-wingman-SPEC.md` § 6 OG-1 and § 3.12, with
`node pa/scripts/wingman_cutover.mjs` (fixes b9f3b14, e27a783, 11bfd27 in the
product/pa repos landed during execution).

## Stage evidence

| Stage | Result | Evidence |
|---|---|---|
| Install | PASS | `npm link` per INSTALL-FOR-AGENTS; `jev-browser-wingman 0.1.0` |
| Machine config | WRITTEN | `~/.jev-browser-wingman/config.json`: `profile_dir=~/.pa/browser-profile`, `secrets_file=~/.pa/secrets.env`; gate/policy off |
| PREFLIGHT | PASS 5/5 | G1 entry, G2 profile-same, G3 profile-not-default, G4 no-foreign-holder, G5 pid 58260 on 9222 carries the profile |
| SNAPSHOT | PASS | `claude-20260922T113605Z`, cookies baseline 90; restore-proof on a throwaway copy 5/5 (snapshot bytes reproduce live file byte-exactly; live untouched; no cookie values stored) |
| PRINT-APPLY | PASS | AFTER byte-identical to the § 3.12 pinned JSON; `--user-data-dir` dropped; wingman entry `["mcp"]` |
| APPLY | PASS | `applied:true`; embedded verify V1+V2+V4 PASS (exit 0) |
| Functional verify | PASS | Drove the LIVE registered entry over stdio MCP: initialize (server "Playwright"), `browser_navigate` to the-internet.herokuapp.com/checkboxes (page loaded, shared-Chrome tab list visible = real attach), `browser_run_code_unsafe` returned `{"isDefault":true,"contexts":1,"cookies":95}` |
| VERIFY (full) | PASS | `verify --expect wrapped --mcp-report C:/wt/tmp/jevw-mcp-report.json`: V1 entry, V2 doctor PASS, V3 state-survives (`isDefault true, cookies 95 of baseline 90`), V4 no-pipe-chrome |
| Doctor | PASS | `jev-browser-wingman doctor --json --client claude`: 8 PASS + registration-portable SKIP (correct: no absolute paths/secret envs) |

## Rollback

Not used for the final apply. Two earlier apply attempts were rolled back:

1. Attempt 1 (product b9f3b14 pending): preflight G4 false-positive — Chrome
   child processes (`--type=crashpad-handler/gpu/utility`) carry
   `--user-data-dir` without the port flag; profileHolders counted them as
   foreign holders. Fixed in b9f3b14 (children excluded).
2. Attempt 2 (script e27a783): runDoctor `execFile('jev-browser-wingman')`
   ENOENT on win32 npm .cmd shims → V2 `wingman-not-installed`. Fixed in
   e27a783; that fix's `shell:true` fallback then stripped JSON quotes through
   cmd.exe (proven: `{"a":"b"}` arrives as `{a:b}`), breaking apply/rollback
   claude calls silently. Fixed in 11bfd27 (shell fallback dropped; claude
   execs exit-code-gated with CUTOVER-REFUSED).

After attempt 2 the tool's own rollback path was broken the same way; the
snapshot's exact original entry was restored via the claude CLI directly and
the tool's `verify --expect original` printed PASS before re-applying.

## Residuals

- Mode remains off (operator's own go sets shadow/on, spec OG-1 step 7).
- Three live sessions still run the pre-wrap playwright MCP spawn
  (`npx … --user-data-dir …`, cmd-wrapped) — they load registrations at start;
  new sessions get the wrap. Staging-window state, risk R3; run OG-2..5 today.
- One `The Internet / checkboxes` tab is open in the shared Chrome. Its
  `performance.timeOrigin` (17:49:50 local) precedes this session's driver
  processes by ~80 s, so attribution (this verify vs an earlier rehearsal) is
  ambiguous; left open rather than risk closing another session's tab.
- Snapshot `claude-20260922T113605Z` retained under
  `~/.jev-browser-wingman/cutover/` for rollback readiness.
