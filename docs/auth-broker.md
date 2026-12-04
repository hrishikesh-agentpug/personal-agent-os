# Auth broker (`pa auth`)

> Audience: anyone wiring a new provider into the phone-approval path, or debugging why a
> worker is stuck waiting on authorization.

The auth broker is a generalized phone-approval path for any tool a worker runs that
needs a human step — a URL to open, a code to type, a key to supply, a yes/no to
answer. One path serves every provider, instead of per-tool ad-hoc asks in chat.

A worker (or a human, via the bot) runs `pa auth request`, waits on `pa auth wait`,
and resumes the blocked tool with the returned value.
Phase A ships the CLI, the broker's own on-disk store, a callback endpoint for OAuth
code flows, the Telegram fallback, and a maintenance job that reaps answered secrets.

Phase B adds `pa auth relogin`, a driver that runs a worker CLI's own login command
and bridges its exchange to the broker (see "CLI re-login" below). It resolves provider
profiles from the `pa auth learn` file over a seeded registry.

## The five shapes

Every auth request is one of five shapes, which decide the typed widget the
requester sees and what "done" means.

| Shape | Human action | Widget | Required params | Completes when |
|---|---|---|---|---|
| S1 | Open a URL, approve | `oauth` | `provider` | the provider redirects to the callback, or the Done button when `confirmable` |
| S2 | Open a URL, type the shown code | `oauth` | `provider`, `user_code` | the tool's own poll, or the Done button when `confirmable` |
| S3 | Read a code on another device, type it in | `secret` | — | the value arrives |
| S4 | Type an API key, password, or token | `secret` | — | the value arrives |
| S5 | Answer yes/no or choose one of several options | `confirm` or `choice` | `options` for `choice` | the choice arrives |

S2 is a *display* shape: the caller already ran its own device-flow exchange (for
example a CLI's own `device-auth` mode) and just needs the code shown to the operator.
The relogin driver is one such caller — it runs a device-flow CLI and mints the S2
widget from the URL and code captured off the child's stdout.

Each shape has a default expiry, used when the caller does not pass `--expires`: S1 and S5
last 12 hours, S2 lasts 15 minutes, S3 and S4 last 1 hour.

## The `pa auth` command surface

```
pa auth request --shape S1|S2|S3|S4|S5 --provider <name> [--prompt <text>]
                [--url <https url>] [--code <user code>] [--option <label>]...
                [--task <vi-id>] [--tenant <t-id>] [--expires <seconds>]
                [--confirmable] [--json]
pa auth wait <request-id> [--timeout <seconds>] [--json]
pa auth answer --request <request-id> [--tenant <t-id>]      # value on stdin, never argv
pa auth learn --provider <name> --shape S1..S5 --command <text>
              [--env <VAR>] [--credential-path <path>] [--expires-days <n>] [--notes <text>]
              [--driver device-flow|stdin-answer|token-env|local-only] [--argv-json <json array>]
              [--url-re <regex>] [--code-re <regex>] [--prompt-re <regex>] [--env-var <VAR>]
              [--status-probe-json <{"argv":[...],"ok_re":"..."}>]
              [--cred-file-json <{"path":"...","expiry_field":"expiry_date","expiry_skew_ms":60000}>]
              [--dead-re <regex>] [--redrive-max <n>] [--widget-expires <seconds>]
              [--stderr-capture] [--clears-cooldown <name[,name...]>] [--quota-re <regex>] [--clean-exit-authed]
              [--credential-family <name>] [--family-driver] [--auto-relogin]
pa auth relogin --provider <name> [--tenant <t-id>] [--timeout <seconds>] [--json]
                [--source manual|auto] [--force] [--requested-by <name>] [--wait]
```

`pa auth request` mints the widget and, when the caller passes no `--task`, files it into
a standing per-tenant conversation instead of a floating request with nowhere to render.
`pa auth wait` polls every 2 seconds until the request is answered, expires, or the
timeout (default 300 seconds) elapses. `pa auth answer` reads the value from stdin, never
from an argument — an argument would land in shell history and process listings. `pa auth
learn` records how to satisfy a provider for next time, in `~/.pa/auth-profiles.yaml`; it
does not itself run anything.

Exit codes follow the same contract as `pa watch`. `0` is success, `2` is a usage or
argument error. `3` means a validator or a missing precondition rejected the request, and
`4` means `wait` timed out or the request expired.

`--url` has one deliberate use: an S2 "display" request has no callback of its own, so a
caller that already has a URL to show passes it here. Everything else that touches a real
secret goes through stdin or the typed widget, never a flag.

`relogin` extends the exit-code contract: `0` is success including `already_logged_in`
and `quota_exhausted` (both signed in), `3` covers an unknown provider,
a `local-only` profile row, or `busy` (another run already holds the credential family's
slot in `~/.pa/auth/relogin-runs.json`), and `4` covers wait timeout, expiry, or a login
child that exited non-zero. `2` stays usage error. `--source` stamps `manual`/`auto` on
the run record; `--force` skips a learned row's `cred_file` probe (no seed has one).
`--requested-by` names the member asking for a run and `--wait` joins the live run
instead of exiting `3` — both under "One run per credential family" below.

## The callback endpoint

`GET /api/v1/auth/callback` on the voice-inbox server is the landing page a provider
redirects the phone back to after a web-based approval step. It is deliberately
un-authenticated (the phone has no session token at that point) and resolved before every
other check the server runs.

The endpoint is single-use and time-boxed. It looks up the pending broker request by the
opaque `state` value on the redirect, rejects anything expired or already used, runs the
provider's configured token exchange, stores the resulting token file, and resumes the
worker that was waiting. Any failure — including the provider sending back an `error`
parameter — returns the same generic "link no longer valid" page, which never reveals
*why* a link failed, so it cannot be used to probe for valid request ids.

Token files land under `~/.pa/auth/` and `~/.pa/`, written with mode `0600`. On Windows,
`mode` only toggles the read-only attribute — there is no POSIX permission bit to set — so
the endpoint also runs a best-effort `icacls` call to restrict the file's ACL to the
current user. That call's failure is swallowed rather than treated as an error; the
Windows hardening is real but weaker than the POSIX mode bit.

## Provider config

Each provider that can use the generalized `oauth` widget is a config row, not a new code
path. A row describes how to build the authorize URL and how to exchange the returned code
for tokens:

```ts
export interface AuthProviderConfig {
  name: string;
  authorize:
    | { kind: 'script'; script: string; argv: string[] }
    | { kind: 'http'; authorize_url: string; scopes: string[]; client_id_key: string };
  exchange:
    | { kind: 'script'; script: string; argv: string[] }
    | { kind: 'http'; token_url: string; client_id_key: string; client_secret_key?: string };
  pkce: boolean;
  token_file: string;
}
```

`kind: 'script'` spawns a repo-relative script and parses its last JSON stdout line;
`kind: 'http'` posts directly to a token endpoint with PKCE when `pkce` is true. An argv
template may only use the placeholders `{chat_id}`, `{redirect_uri}`, `{code}`, and
`{state}` — anything else throws at render time, never shipping an unrendered literal to a
spawned process.

Phase A registers exactly one provider, Google, using the `script` kind on both sides;
both point at the same start/finish script pair that already drives the Telegram-based
Google reauth flow, so the codebase keeps only one Google token exchanger. Adding a
provider (Claude, Codex, Gemini, GitHub, Cloudflare, z.ai, Groq, COROS, Strava) is a new
config row here, not a new dispatcher.

## The profiles file

`~/.pa/auth-profiles.yaml` records how a provider was satisfied, for reuse the next time
the same tool needs authorization. `pa auth learn` upserts one entry per provider, replacing
it whole rather than merging fields:

```yaml
github:
  shape: S2
  command: gh auth login --with-token
  env: GH_TOKEN
  credential_path: keyring
  expires_days: 0
  notes: device flow must be enabled per app
  learned_at: 2026-09-10T06:00:00.000Z
```

Reading it back, `resolveCliAuthProfile` gives a learned row precedence over the seeded
provider registry — a row carrying `driver` wins outright; a row without driver fields
merges field-by-field over the seed. The profile schema below lists the driver fields
`pa auth learn` accepts — all optional, additive. Three follow the same pattern:
`--credential-family <name>` (lowercase, `^[a-z0-9_-]+$`), `--family-driver` (refused
without `--credential-family`), and `--auto-relogin`. Each merges as `row.x ?? seed.x`, so
a learned row written before the field existed inherits the seed's value.

## CLI re-login (`pa auth relogin`)

When a worker CLI's token dies, an operator can re-login from the phone instead of the
PC. `pa auth relogin --provider <name>` resolves a `CliAuthProfile` (learned row first,
then the seeded registry in `pa/src/lib/auth/provider-registry.ts`) and runs `runRelogin`
(`pa/src/lib/auth/relogin-driver.ts`) over an injected IO seam — the driver never spawns
or touches the ledger, so flows are unit-tested over fakes. The registry seeds exactly the
verified fleet:

| Provider | Login command | Flow shape | Driver | Status probe |
|---|---|---|---|---|
| `claude` | `claude auth login` | Hosted OAuth URL to stdout + `Paste code here if prompted >` stdin read — fully phone-completable | `stdin-answer`, S3 | `claude auth status` → `{"loggedIn":true,...}` |
| `codex` | `codex login --device-auth` | Prints `https://auth.openai.com/codex/device` + one-time code (15-min expiry); CLI self-polls, nothing returns to stdin | `device-flow`, S2 | `codex login status` → `Logged in using ChatGPT` |
| `devin` | `devin auth login --force-manual-token-flow` | Skip browser auth, paste a token manually; where the token is minted is unverified — the CLI instructs at runtime | `stdin-answer`, S4 | `devin auth status` → `Logged in (via Devin).` |
| `zclaude` | — (no login command; `ZHIPU_API_KEY` env sourced from `~/.pa/secrets.env`) | Mint a key at the z.ai console, write it into secrets.env | `token-env`, S4 | key present in secrets.env |
| `agy` | `agy -p ok` (implicit — no auth subcommand exists) | Hosted OAuth URL + paste-code prompt; ~60 s child timeout, bounded re-drive (≤9) | `stdin-answer`, S3 | None (see "Signed-in children") |
| `agyc` | — (no auth subcommand; shares agy's keyring sign-in) | Shares agy's credentials — `credential_family: gemini`, so a relogin request rewrites to the agy flow rather than exiting 3 | `local-only` (never a driver: `family_driver` lives on agy) | `requires_local_browser` |

`kgzclaude`/`kgqclaude` are excluded (key is session-ephemeral, auto-resolved per run); `opencode`
is excluded (unverified, not in the fleet list).

A profile row carries everything a driver needs:

```ts
export interface CliAuthProfile {
  provider: string;                       // registry key
  driver: 'device-flow' | 'stdin-answer' | 'token-env' | 'local-only';
  shape: 'S2' | 'S3' | 'S4';              // widget shown (device-flow=S2, stdin-answer=S3|S4, token-env=S4)
  argv?: string[];                        // login command (argv array, no shell parsing)
  status_probe?: { argv: string[]; ok_re: string };  // exit-0 + regex → already logged in
  url_re?: string;                        // stdin-answer: capture the auth URL from child stdout
  code_re?: string;                       // device-flow: user-code capture
  prompt_re?: string;                     // stdin-answer: "child is waiting for the paste" line
  env_var?: string;                       // token-env: secrets.env key to write
  prompt_template?: string;               // widget prompt; '{url}' interpolated for stdin-answer
  notes?: string;                         // shown verbatim in local-only output and docs
  cred_file?: CredFileProbe;              // file-based credential probe
  clean_exit_authed?: boolean;            // clean URL-less exit ⇒ already_logged_in
  quota_re?: string;                      // quota text ⇒ quota_exhausted
  dead_re?: string;                       // transcript phrase meaning "this child is dead for auth purposes"
  redrive_max?: number;                   // max re-spawns after iteration 1 (absent ⇒ 0)
  widget_expires_seconds?: number;        // per-mint expiresSeconds override
  stderr_capture?: boolean;               // merge child stderr lines into the stdout iterator
  clears_cooldown_for?: string[];         // workers whose auth-error bench clears on success
  credential_family?: string;             // name of the shared credential store members write
  family_driver?: boolean;                // true ⇒ this member's relogin drives the whole family
  auto_relogin?: boolean;                 // true ⇒ the proactive auto-trigger may drive it
}

export interface CredFileProbe {
  path: string;             // '~' expands to os.homedir()
  expiry_field?: string;    // JSON key holding epoch-ms expiry
  expiry_skew_ms?: number;  // default 60_000
}
```

The four driver kinds:

- `device-flow`: spawn the login command, line-buffer stdout, strip ANSI + OSC-8
  escapes, apply `url_re`/`code_re`, mint an S2 widget — then wait only on the child
  (the widget is display-only, no broker poll). Exit 0 closes the request `answered`;
  a nonzero exit or the watchdog closes it `expired`.
- `stdin-answer`: spawn, capture the auth URL with `url_re`, mint the profile's shape
  (S3/S4) with `{url}` interpolated into the prompt, `wait` for the phone answer, read
  the secret via its pointer, and type `value + '\n'` into the child's stdin.
  `prompt_re` is a warn-only safety check — it never blocks the answer.
  With `redrive_max` set, a dead child respawns and the run's one card gets the fresh
  URL; the answer goes into the live child only.
- `token-env`: mint S4, wait, read the secret pointer, write it into `secrets.env`
  through `secrets-writer.ts` — no child at all.
- `local-only`: no widget, no spawn. Prints the profile `notes` plus the
  `requires_local_browser` verdict and exits 3 after paging the operator — that paging
  IS the notification, so it is deliberately non-quiet.

`local-only` is the honest ceiling where no hosted flow is observed: the driver says so
rather than minting a widget nobody can complete. Agy's 2026-09-27 production specimen
overturned its localhost premise — the consent redirect targets hosted
`antigravity.google/oauth-callback`, so its row drives `stdin-answer`. `agyc` keeps its
`local-only` row because one provider's specimen never promotes a sibling; the family
rewrite below routes that request to the agy flow that restores the shared store.

The child runs under an environment allowlist (PATH, HOME, APPDATA, proxies, PA_HOME —
never the driver's own env, which carries secrets) with `shell: true` +
`windowsHide: true`, and a `PA_AUTH_RELOGIN_TIMEOUT_MS` watchdog (default 20 minutes,
just over codex's 15-minute code window) kills a login the operator abandoned. The
driver's own stdout is a single `JSON.stringify(outcome)` line for every status;
`runRelogin` returns `{ok, status, provider, error?, note?}` with `status` ∈
`completed|already_logged_in|quota_exhausted|local_only|failed|timeout|expired`.

### One run per credential family (2026-09-30)

Two providers sharing one credential store must never hold two sign-ins at once. Three optional profile fields declare the grouping: `credential_family` names the shared store, `family_driver` marks the one member whose relogin drives the family, and `auto_relogin` opts that member into the proactive trigger. `runKeyFor(provider)` is that driver, or the provider itself; every read and write of the `active` and `runs` maps in `~/.pa/auth/relogin-runs.json` resolves through it, making it the only place a run key is decided. `agy` and `agyc` share the `gemini` family with `agy` as the driver, so `pa auth relogin --provider agyc` writes `shares the gemini credential store — driving the agy sign-in` to stderr and runs the agy flow. The record carries `requested_by: 'agyc'` and `holder_start_ms`; `finishRun` copies both onto the terminal `runs[]` row.

A second entry point into a live run exits `3` on two stderr lines and prints nothing to stdout: the holder's pid and start, then `a sign-in card for this credential family is already live in the voice inbox`. `--wait` turns that refusal into a join: the arm polls every 2 seconds until the holder is gone, then prints one JSON line carrying that run's terminal status plus `joined: true`, mapped to the usual exit code. The deadline is the smaller of `--timeout` and the run-state max age, so an abandoned run answers `timeout` with exit `4`. A holder that died without a terminal row reports `failed` with `error: 'holder exited without finishing'`.

The run record also carries a `minted` flag (2026-10-05): the io wrapper calls `noteMint` (`pa/src/lib/auth/relogin-run-state.ts`, holder-only) on the first successful card mint, and `finishRun` copies it onto the terminal `runs[]` row. The silent-death page below consumes it.

An `active` record whose pid is alive is not proof of a live sign-in — Windows reuses pids — so `verifyRunLive` (`pa/src/lib/auth/relogin-run-state.ts`) is the identity check every reader shares. An unavailable snapshot, or a pid absent from one that arrived, reads as live: no data never means reap. A non-empty command line must match `/\bpa(?:\.js|\.cmd|\.bat)?\b[^\n]{0,160}\bauth\s+relogin\b/i`; anything else, including the test runner's own command line, means the pid was recycled. With no command line to read, the process start must sit within 120 seconds of `holder_start_ms`, or 300 seconds of `started_at` on a record predating that field. `acquireRun` runs the check inside the lock.

A re-drive leaves a window where the previous sign-in URL is dead but still published. `clearRunLink` closes it — the driver calls it at the top of the loop, before the next child spawns — holder-only, never throwing, a no-op when nothing was published. `refreshAuthLink` on a live run whose `auth_url` is absent or not `https` answers `{ok: true, status: 'starting'}` and spawns nothing.

The driver fires one push at the first completable card of each run, manual and auto alike — a minted card is visible in the app, but nothing otherwise wakes the phone: `notifyAttention` with `{webPush: true, pwaCard: false, quiet: true, pushUrl: './#c=<conversationId>'}`. The `input_requests` row is already the card, so a born-done PWA card would duplicate it, and `quiet` keeps the result line off the driver's one-JSON-line stdout contract. Every driver mint passes `MintRequestInput.notify: false` so the broker's per-mint notification cannot double-fire on a re-mint, and a failed push never fails a sign-in.

### Standing conversation (2026-10-16)

Relogin cards land in the tenant's standing conversation: both driver mints pass neither `freshConversation` nor `conversationId`, so run-scoped minting is retired and the evergreen card rotates in place. `pa/scripts/retire_abandoned_relogin_conversations.py` is a one-shot cleanup of run conversations left earlier (dry-run default; `--apply` retires via `task_complete.py`), not a declared maintenance job.

## Auto-trigger (2026-09-28)

A failed agy dispatch whose exit output matches the auth-expired text detached-spawns
`pa auth relogin --provider agy --source auto` from `worker-exec.ts` — the card appears
with no operator command. `~/.pa/auth/relogin-runs.json` admits one live run per credential
<!-- operational, kept -->
family across every entry point; a second exits `busy`. `PA_AUTH_AUTO_RELOGIN=0` disables the
trigger only. The unattended bounds:

| Bound | Value |
|---|---|
| Re-drives | ≤9 children, ≤9 cards (`redrive_max: 8`) |
| Wall clock | ≤ 20 min (relogin watchdog) |
| No-challenge iters | 2 consecutive ⇒ `failed` |
| Widget row | 900 s per mint |
| Runs/family | 1 live (manual + auto lock, keyed on `runKeyFor`) |
| Live-request veto | pending/exchanging row ⇒ skip |
| Spacing | ≥ 30 min between auto-spawns |
| Unanswered auto-runs | ≤ 2 / 24 h ⇒ `auto-backoff` |
| Quiet window | local hour < 7 ⇒ skip |
| Kill switch | `PA_AUTH_AUTO_RELOGIN=0` |
| Fresh creds veto | learned `cred_file` `fresh` ⇒ no spawn |
| Cancel veto | cancelled parent ⇒ no trigger |
| Worst-case wake | ≤ ~18 cards/day |
| Spawn budget | spawn only after all gates |
| State growth | runs pruned to 50 |
| Orphan widget | closed `expired` on run exit |

Eligibility is a property of the profile, not a hardcoded provider name: `maybeAutoRelogin`
resolves the worker through `familyDriverFor` and asks whether the resolved profile carries
`auto_relogin`, so the gate is data and the spawn argv carries that resolved name plus
`--requested-by <worker>`. Its live-run scan uses `verifyRunLive` rather than a bare pid
check, so a recycled pid cannot suppress a sign-in that is genuinely needed.

Two properties address the 2026-10-04 auto-runs that minted no card:

**Attended tap bypass.** The card's "Continue with <provider>" tap spawns through the
same `maybeAutoRelogin` with `attended: true`, skipping exactly three gates the unattended
path keeps: the local-night quiet window, the 30-minute spacing, and the 2-unanswered/24h
`auto-backoff` — the unattended gates protect a sleeping operator; a tap asks. Everything
else still binds: `autoEligible`, the `PA_AUTH_AUTO_RELOGIN=0`
kill switch, `no-profile`, `fresh-creds` veto, the live-request veto (tapped row exempt
via `exceptRequestId`), and the one-live-run-per-family lock. The worker-exec failure
trigger stays `attended: false` (the default), so failure-driven spawns still respect the
backoff.

**Silent-death page.** A run that reaches `failed`/`timeout`/`expired` without ever
minting a card pages the operator via `notifyAttention` (`webPush: true, pwaCard: false,
quiet: false`), manual and auto sources alike. The page's input is the run's in-process
`mintedCard` flag, set the instant a mint resolves — not the run-state `minted` stamp
(the durable forensic mirror): a lost annotation must never turn a card the operator did
see into a page. The page fires inside the `finally` after `finishRun`, so a driver throw
pages too; it never throws outward and never changes the command's exit code. A run that
minted (the operator saw a card) stays silent.

**Signed-in children.** agy signs in from the OS keyring each boot
(`~/.gemini/oauth_creds.json` is dead). A keyring or refresh timeout can make one
boot challenge, identical to a real expiry, while the following relogin child just
answers `ok`. With the agy row's `clean_exit_authed`, exit 0 with output and no URL,
paste prompt, challenge, dead or quota text ends the run `already_logged_in`; a
`quota_re` match ends it `quota_exhausted`. Neither pages; the arm clears only
`auth-error` benches.

The attended walkthrough (triggers, newest-card rule, verification, premise-failure
paths) lives in the operator-local runbook `plans/runbooks/agy-relogin.md`.

## The Telegram fallback

Two paths exist for operators without the PWA open. An inline `auth:<provider>:<request
id>` button opens the pending request's authorization link. A `/secret <request-id> <value>`
command delivers a secret or API-key value the same way `/auth` already delivers a Google
code — the bot deletes the triggering message immediately, and the value never reaches a
log line, an argument list, or the bot's reply.

Telegram may already have shown a notification preview of that message before the bot
deletes it. Deletion closes the exposure in the chat; it does not un-show a preview a
phone's lock screen already rendered. Treat `/secret` as "gone from the chat," not
"never displayed."

## Answer retention

An operator-typed secret answer sits in plaintext on disk only long enough to be delivered.
Once the broker's own record shows a value was delivered, that answer file is deleted after
1 hour. A secret answered by a widget the broker never tracked — created directly by a
worker script rather than through `pa auth request` — is instead reaped 24 hours after the
underlying task record shows it as answered, the only signal available for that path. The
broker's own short-lived request rows are deleted 24 hours after they expire or are
delivered; they are handoff state, not an audit trail.

## Operator setup

Using the Google provider through the callback (instead of the older paste-back flow)
needs one registration step: add `<relay public base URL>/api/v1/auth/callback` as an
authorized redirect URI on the Google OAuth web client, and point the deployment's
`GOOGLE_AUTH_REDIRECT_URI` at that same URL. The relay's public base URL is the stable
address the edge relay publishes for the voice-inbox app; see
`docs/voice-inbox-config.md` for where that value lives. The older bridge page
and the `/auth` paste-back command both keep working during the transition — nothing in
Phase A removes either.

## Known gaps and Phase B follow-ups

- **Provider label capitalization.** The PWA's oauth widget titlecases an unrecognized
  provider name for display (`github` renders as "Github", not "GitHub"). A real per-provider
  display-name table is Phase B work, once more providers exist to justify one.
- **The broker-row shape is duplicated across two packages.** `pa`'s own copy
  (`pa/src/lib/auth/store.ts`) and the voice-inbox server's copy
  (`projects/voice-inbox/src/auth-providers.ts`) each independently implement the same
  frozen JSON row shape, by design — the two packages do not import each other's compiled
  output. `pa/tests/auth-store-cross-package.test.ts` pins the two copies byte-identical
  (regex-extracted from source, since `pa` cannot import the other package); it fails on
  either file drifting, but a change meant for both still has to be made twice.
- **The `pa secrets set` command does not exist yet.** Its internal half landed in Phase
  B — `pa/src/lib/auth/secrets-writer.ts` is the parse-preserving `secrets.env` updater
  the relogin driver's `token-env` flow writes through — but no CLI surface exists on it
  yet, and durable non-env credentials keep landing in `~/.pa/auth/` with S4 answers
  handed back as pointers.
- **Provider profiles and smoke coverage** for the rest of the CLI fleet (Gemini,
  GitHub, Cloudflare, Groq, COROS, Strava) remain open. The older bridge page and
  `/auth` command retire after that release, not before.
- **A dead widget can outlive its own expiry in the app.** Nothing today expires the PWA's
  view of a ledger request when the broker's own copy of that request expires first, so an
  operator can see a widget that looks live but cannot be answered.
