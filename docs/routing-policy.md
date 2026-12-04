# Routing policy

Your routing policy is a Markdown file you write in your own words. The system reads it,
turns it into routing settings, checks those settings against the real router, applies
what is safe, and tells you what changed.

Nothing happens until you switch the feature on. Everything below is inert until
`model_router.policy.enabled` is `true` in your config.

## What it does

Once enabled, a background job every five minutes looks at your policy file. When the
words changed since the last compile, it hands the text to a worker that returns a
proposed set of settings changes and a list of checkable rules. The system then runs
those rules against the real router over a grid of situations before anything touches
your config, applies the changes that passed, and opens a card in the assistant's web
app naming every change with a one-tap undo.

A second job, once a night, reads yesterday's routing decisions. It tells you when one of
your rules was broken, or when an assistant ran into a wall the router could have seen
coming.

## The policy file

The file is `routing-policy.md` in your PA home directory. `pa init` writes a scaffold
there; `pa routing-policy append --task <id>` and `--topic <chatId>_<threadId>` add a
message you sent in the app or in chat; `pa routing-policy replace` replaces the body.

The format is plain Markdown, and any `<!-- comment -->` block in it is guidance for you
and never reaches the compiler. An optional YAML front-matter block at the top may carry
a single `updated:` date; nothing else in it is read. An empty or whitespace-only body
means there is no policy, so nothing compiles and nothing changes.

The text you write is yours alone. It never becomes a model prompt, and secrets in it are
redacted before the system stores anything.

## From words to settings

The path from your sentences to your config has four steps, and each one can stop the change.

- **Compile.** A worker reads your text plus the settings you already have and returns
  the changes it proposes, the rules it derived, and any sentence it could not express.
- **Check.** A static grid drives the real router over every combination of need and time
  the router could face, with the proposed settings in force, and evaluates your rules
  against each decision. A policy that bans every assistant for some situation leaves
  the compiler nothing legal to pick, and one built-in rule catches exactly that.
- **Apply.** Changes that pass the checks are written automatically. Changes whose class
  is listed in `policy.tap_required` wait for your tap on the card instead.
- **Card.** One card names the applied changes and offers Keep or Undo. Tap-required
  changes get a second card with Apply or Discard. Nothing is applied silently and nothing
  is unreversible.

### The settings a policy may change

A path names a whole value. Any path not in this table is refused by the compiler, so a
policy can never widen the router's own configuration.

| Setting | Change | Needs your tap |
|---|---|---|
| `model_router.table` | the order assistants are tried in | no |
| `model_router.zai_workers` | which assistants count as peak-hour billed | no |
| `model_router.effort_projection.<worker>` | the effort levels one assistant uses | no |
| `model_router.scoring.weights` | how fit, likelihood, allowance and your order are weighed | no |
| `model_router.scoring.min_headroom` | the reserve of allowance kept per assistant | no |
| `model_router.scoring.prefer` | which assistant to lean towards | no |
| `cost_tier.peak_window_utc` | when peak hours are | no |
| `cost_tier.rules` | demote or ban rules | yes, when a rule is a ban |
| `workers.<name>.manual_only` | whether an assistant is only used when named | yes |
| `workers.<name>.priority` | an assistant's fallback position | yes |

Every other key is out of scope by construction. That covers the router's enable flag, its
surfaces, its channels, its ladder and its shadow path. It also covers its policy, profile and
scoring-enable keys, and every key under the channel, voice-inbox, git, maintenance, bot
and topic blocks.

### Tap classes

A change needs your tap when its class is in `policy.tap_required`, which defaults to
`ban`, `manual_only` and `priority`. Set `policy.auto_apply: false` and every change waits
for you instead.

### Undo and drift

Every applied change is recorded with the value it replaced, and undo puts that value
back. Undo is offered for `policy.undo_retention_days` days, default 7. Undo itself refuses
when the current value at a path is no longer the one the change wrote — someone or
something else moved it since — and the card then offers the forced variant and names every
path that drifted. A change that has been replaced by a newer one is marked superseded and
can no longer be undone.

### Only the changed values are rewritten

The writer splices ranges into the YAML text rather than re-serializing it. Every comment,
blank line, key order and line ending outside the value being changed survives byte for byte,
and the spliced text is re-parsed and re-read from disk before the change is accepted. A
failed re-read restores the pre-edit snapshot and says so on the card.

## Rules the system checks

Each rule is the machine-checkable form of one of your sentences, and the nightly audit
evaluates it against decisions that already happened.

| Rule | What it checks |
|---|---|
| `never-dispatch` | an assistant you banned was chosen, or appeared anywhere in the candidate chain |
| `try-last` | an assistant you asked to try last was chosen while an un-demoted alternative followed it |
| `serve-with` | a tier you scoped to certain assistants was served by another |
| `effort-cap` | an assistant you capped ran above the cap |
| `min-headroom` | an assistant ran with less remaining allowance than your reserve |
| `prefer` | a fresh table-ordered decision put the assistant you preferred behind the one you preferred it over |

Two rules are built in and cannot be removed. One requires every situation to stay
resolvable, so a policy that bans too much fails instead of stranding the compiler. The
other requires a new peak-hour rule to carry the legacy peak demotion forward unless your
policy quotes the words that drop it.

Decisions the table did not make are counted, never evaluated: a backup judge's answer
(`rung2:*`), the built-in fallback order (`floor`), or a fail-open path. The table did not
speak for them, so they cannot be violations.

## Remaining allowance

Remaining allowance has two layers, and they do different jobs.

Cooldowns are the reactive layer. A provider's own error text puts a worker into a cooldown
through the existing rate-limit state, and a cooling worker is skipped. That is the only
fact that ever makes a worker unavailable. Headroom is the proactive layer: a per-worker
file records what is left before anything is dispatched, and low headroom only ever moves a
worker later in the chain. Headroom never writes a cooldown, and an unknown headroom never
blocks anything.

Each worker reads its allowance from the source you configure. Every status below was
checked on 2026-09-30.

| Source | Mechanism | Status | Source |
|---|---|---|---|
| `zai` | `GET https://api.z.ai/api/monitor/usage/quota/limit` with the coding-plan key | unofficial but vendor-shipped | https://docs.z.ai/devpack/extension/usage-query-plugin |
| `claude-oauth` | `GET https://api.anthropic.com/api/oauth/usage` with the Claude Code sign-in token | unofficial | https://github.com/anthropics/claude-code/issues/31021 |
| `agy-usage` | spawn `agy -p /usage --output-format json` | vendor-shipped | https://github.com/google-antigravity/antigravity-cli/issues/590 |
| `devin-usage` | spawn the `command` you configure and read the Devin status line it prints (`Pro · 91% remaining (resets in 15h 57m)`) | added 2026-11-15; no default — the shipped decoder is `pa/scripts/devin-usage-print.py` (reads the CLI's `user_status` cache; field mapping verified against a live banner 2026-11-16) | `fixtures/devin-usage/recorded-usage.txt` |
| `codex-stream` | the rate-limit windows the codex stream already reports after every dispatch | official | https://developers.openai.com/codex/app-server |
| `codex-app-server` | the app-server's own account read | deferred; always unknown | https://developers.openai.com/codex/app-server |
| `estimate` | sum this worker's own telemetry inside the plan windows you declare | measured from logs | none — your config is the source |

An unknown `type` or unit, an unrecognised field, a non-2xx response or a missing
credential all fail closed to `unknown` with an error token, never to a partial guess.
z.ai reports an auth or entitlement failure as HTTP 200 with an error in the body, so the
parser branches on the body. The Codex app-server read is reserved and not built.

Kaggle's estimate is a lower bound. A session burns quota while idle, so wall time
understates the burn, which is why such workers are manual-only (used only when a run
names them), and their headroom only matters to such a named run and to the nightly audit.

The knobs are `workers[].quota.source`, `workers[].quota.command` for the spawn sources
(required for `devin-usage`; a `devin-usage` block without it is dropped with a warning),
`workers[].quota.credential_env`, `workers[].quota.pool` (for `agy-usage` only: `gemini` | `3p`),
and `workers[].quota.plan`, the window list that turns
telemetry into a percentage. Without a plan, an estimate-only worker records `none`.

Devin shows usage only inside an interactive session, and a guessed `devin -p /usage`
may run as a billed prompt, so `devin-usage` never picks its own command. Point `command`
at something that prints the status line: the shipped `pa/scripts/devin-usage-print.py`
decodes the CLI's `user_status` cache (the banner's own data source — verified
2026-11-16: cache field 14 matched the live banner's remaining percent, field 17 its
reset time, to the minute) and prints that line without starting a session; the data
is as fresh as the last interactive Devin session. The parser reads only the observed
wording (percent *remaining*, time until reset).
It records the plan name as the window label, and `minutes: 0` because the line never
states the window length. Every Devin window is stamped `scope: paid`: Devin's free models
kept answering while the plan quota was spent, so the Models page keeps Devin Ready while
any free model is switched on. Headroom agrees: when the fleet snapshot can see a catalog free model left on in prefs, a SPENT paid window stops binding (a partially used one still counts, and with nothing left the headroom reads `unknown`, which changes nothing — §2.10 D3/D9). A caller that cannot see the catalog or prefs keeps the plain max.

Two workers can share the `agy` CLI yet bill separate pools. `pool: gemini` keeps only the
Gemini Models windows; `pool: 3p` keeps only the Claude and GPT models windows. Each worker's
headroom then comes from its own pool alone, and each writes its own state file. Without
`pool`, the worker takes the conservative worst of all four windows.

## Model and assistant profiles

The profile store holds three layers. The shipped layer is a data module of generic,
dated model facts. The researched layer is public web research that the weekly job
refreshes, with a dated https source behind every value. The measured layer is what your
own fleet actually did: success rate, early-quit rate and latency per worker and model.

Research is accepted only with at least one dated source, and a strength that moves by 0.2
or more needs two sources on different sites. A fact is never carried across model
generations, and a model nothing current was found for is left out. Profiles never reach a
model prompt.

Freshness is explicit: a researched strength decays toward the shipped value as it ages
past `model_router.profiles.max_age_days`, so a stale research run degrades rather than
overrides. Measured statistics are used only past a minimum sample count. A missing or
corrupt store file falls back to the shipped layer and never throws.

## The scoring stage

Each candidate row gets a score from four parts and the chain is ordered
by it:

```
s = w_fit·fit + w_p·p + w_headroom·h + w_rank·rankPrior + bias
```

`fit` is how well the model's profile matches the tier the classifier asked for, `p` is the
classifier's probability for that worker, `h` is remaining allowance, and `rankPrior` is your
table order. Defaults are `fit 0.25`, `p 0.35`, `headroom 0.15`, `rank 0.25`. The default
reserve is 0.10, an unknown headroom counts as 0.5, and a `prefer` entry adds 0.15.

Scoring is always live: the scored order drives the chain.

Scoring never touches placement, the floor, or the classifier's question. It only re-orders
workers inside one turn's candidate list, which is why a filing that already has a home keeps
it and only its worker, model and effort can change.

## Jobs

| Job | Every | What it does |
|---|---|---|
| `routing-policy-cycle` | 5 min | compiles a changed policy, checks it, applies the safe part, opens the cards; prunes apply snapshots past the undo window |
| `quota-poll` | 5 min | reads each worker's quota source into its own file, and estimates where no provider read exists; after each successful fresh write it asks the availability module whether the measurement retires a stale cooldown record |
| `routing-policy-audit` | 24 h, idle | checks yesterday's decisions against your rules and reports walls and profile drift |
| `model-profile-recalibrate` | 24 h, idle | folds this fleet's measured statistics into the profile store — router telemetry plus free-stack lane run outcomes (opencode/kilo hop ledger; rate-limited runs excluded) |
| `model-profile-research` | 24 h, idle | refreshes the researched profile layer from public dated sources |

`pa maintenance list` shows them with their schedules and `pa maintenance status` shows what
each one last did. Cadence overrides live in the `maintenance:` block.

## Commands

```
Usage: pa routing-policy show
       pa routing-policy status [--json]
       pa routing-policy append (--task <vi-id> | --topic <chatId>_<threadId> | --stdin)
       pa routing-policy replace (--task <vi-id> | --topic <chatId>_<threadId> | --stdin)
       pa routing-policy compile
       pa routing-policy check [--json]
       pa routing-policy keep|undo|apply|discard <ra-id> [--force] [--force-snapshot]
       pa routing-policy recompile
       pa routing-policy mute <assertion-id>
```

`append` and `replace` record your own words from an app task, the newest message in a
conversation, or standard input. `compile` forces one compile tick now. `check` runs the
rules against your current settings and exits 0 on pass, 1 on fail. The decision verbs
answer a card from your terminal, and `--force` overrides an undo drift while
`--force-snapshot` restores the whole pre-edit file. `mute` silences one rule for 7 days.

Exit codes are 0 for success, 1 for a refusal or failure with one plain line on standard
error, and 2 for a usage error.

## Safety

Excluded keys are refused at compile time, not silently ignored. The list is the router's
enable flag, its surfaces, channels, ladder, shadow path, sticky and ratchet behaviour, and
its policy, profile and scoring-enable keys. It is also every worker field other than
`manual_only` and `priority`, plus every key under the channel, voice-inbox, git-workflow,
maintenance, bot and topic blocks. No whitelisted path reaches placement, so a policy can
never move a filing that already has a home.

Secrets never enter a log, a card, a model prompt or a file. The policy text, every quota
read and every operator-facing message passes through redaction, and a provider token or key
is sent only to its own provider. A change is written only after the spliced file re-parses
clean and re-reads from disk with the intended values, and a failed re-read restores the
snapshot.