---
cron: "30 13,23 * * *"
on_missed: all
cwd: "${PA_FRAMEWORK_ROOT}/projects/daily-mail-brief"
secrets:
  - OBSIDIAN_BRIEFS_DIR
  - PA_FRAMEWORK_ROOT
worker: agy
operator_output: true
cmd: "python3 scripts/run_brief.py || python scripts/run_brief.py"
---

# Daily mail brief

Twice daily (13:30 and 23:30 UTC by default — adjust to your timezone), fetch new
Gmail headers, triage them via an LLM, and deliver a concise briefing as an app card to the operator's inbox.

**Setup required before this skill works:**

1. Set up Google OAuth: place `google-credentials.json` + `google-token.json` in `~/.pa/`. See `projects/daily-mail-brief/README.md` for the OAuth flow.
2. Set `PA_FRAMEWORK_ROOT` in `~/.pa/secrets.env` to the absolute path of your cloned pa-framework. This skill's `cwd` interpolates it.
3. The briefings deliver as an app card to the default pwa conversation (`operator_output: true` — no destination fields).
4. Optionally set `OBSIDIAN_BRIEFS_DIR` for Obsidian archival; if unset, archival is skipped silently.

**What it does:**

1. **Preflight auth check** (`scripts/preflight.py`) — verifies Gmail OAuth still works.
2. **Fetch headers** (`scripts/fetch_headers.py`) — pulls all email headers for the 12-hour window since last run.
3. **Triage** — the agy worker classifies each as `ACTION_REQUIRED`, `NOTEWORTHY`, or `SKIP`.
   - **Charges Watch** (`scripts/charge_watch.py`) — after each fetch, scans the window's emails for bank/card charges, fees, levies, penalties, AMC, annual/renewal fees, auto-debits, e-mandates, subscriptions, EMI, GST, forex markup, and bounce/dishonour charges, then diffs them against a persistent ledger at `<PA_HOME>/daily-mail-brief/charges_ledger.json`. Flag categories: `NEW_CHARGE`, `AMOUNT_JUMP`, `MICRO_DEBIT` (₹1–10), `FEE_LANGUAGE`, `MANDATE_REQUEST`. Flagged items appear as an optional `⚠️ *Charges Watch (N)*` section (between Worth Knowing and Skipped, omitted when zero items) with a one-line playbook: question the charge with the bank — questionable charges are routinely reversed on request. New, increased, or unknown-merchant charges escalate to `ACTION_REQUIRED`; items already in the Charges Watch data stay `NOTEWORTHY` and are not duplicated in the LLM's own sections.
   - **Escalations** — security alerts the user may not have initiated (login OTP, new device/login, password/contact change), government/tax/regulatory notices (income-tax, GST, MCA, e-challan, legal), and failed autopay / bounced mandate / SI failures escalate to `ACTION_REQUIRED`.
   - **Newsletter Digest** — newsletters from the user's priority sources (`<PA_HOME>/data/profile.json` `preferences.news.priority_sources`; fallback The Ken, The Information, Economic Times, Axios) are summarized in an optional `📰 *Newsletter Digest (N)*` section (two-sentence takeaways in the briefing; deeper 4–6 sentence analysis in the PDF), omitted when zero items. Other mass newsletters stay `SKIP`.
4. **Fetch bodies** (`scripts/fetch_bodies.py`) — selective full-body fetch for ambiguous entries.
5. **Compose briefing** — markdown summary with sections per category.
6. **Deliver the card** (`scripts/send_operator.py`-style stdout relay) — the worker output is routed via the `operator_output` declaration.
7. **Obsidian archival** (optional) — `scripts/write_obsidian.py` copies the briefing to `${OBSIDIAN_BRIEFS_DIR}/${date}-{morning|evening}.md` if env var set.
8. **Skill chaining** — if any email triggers a downstream skill (e.g., a portfolio statement → `portfolio-reports`), emits `[pa run <skill>]` as a trigger.

The pipeline includes deterministic charge/fee watch and priority-newsletter synthesis — the job of the standalone `oracle` skill, retired to `_deprecated/skills/oracle.retired-2026-09-24/` — alongside email triage, delivered alongside the brief as operator-facing output.

This skill demonstrates:

- **`on_missed: all`** — catch-up mode processes all missed windows (up to 10), not just the latest.
- **`worker: agy`** — explicit worker override (default would be priority-ordered).
- **Env interpolation** — `cwd` uses `${VAR}` syntax (the delivery declaration carries no interpolated values) substituted at skill-load time from `~/.pa/secrets.env`.
- **`secrets: [...]`** — env vars from secrets.env are injected into the spawned worker process.
- **Assertion contract** — the briefing script verifies the `[pa assert] emails.json listed={n}` header matches the actual email count before sending.

The body above is the prompt sent to agy, but since `cmd:` is also set, the framework runs the Python script directly without delegating to the LLM. Comment out `cmd:` to switch to LLM-delegated mode where agy receives the body as its prompt and orchestrates the Python scripts via tool use.
