# Voice-inbox edge relay (`relay/`)

A long-poll pull relay that gives a localhost service a stable HTTPS URL on the
operator's own Cloudflare free account. The home machine makes outbound connections
only: its poller claims parked requests and delivers responses back. Nothing inbound
ever reaches the home network. No domain, no tunnel, no paid plan.

The relay is generic — any localhost HTTP service can front through it. The voice-inbox
PWA is the first consumer; nothing in `relay/` imports the app. The relay is
byte-faithful: response bytes and headers arrive verbatim, so the app's bearer-session
auth works unchanged.

The path of a request has four hops. The browser fetches the stable URL, and the
worker parks the request in a Durable Object mailbox. The home poller claims it with a
long-poll, executes it against `home_base_url`, and posts the response back. The
worker hands the response to the waiting browser.

## Layout

| Path | Role |
|---|---|
| `relay/protocol.js` | ONE source: constants, header filters, envelope codecs, base64, pure mailbox model. Runs in workerd and node:test unchanged. |
| `relay/worker.js` | Workers entry (routing, secret check, stream pass-through) + the `Mailbox` Durable Object. |
| `relay/wrangler.toml.example` | Tracked deploy template. The live copy (`wrangler.toml.live`) is generated and gitignored. |
| `relay/relay.config.example.json` | Poller timing defaults; `relay_setup.mjs` copies them into `relay.json`. |
| `relay/test/*.test.mjs` | node:test units — `npm test` scans this directory (plain `.mjs`, no build step). |
| `scripts/relay_setup.mjs` | One-command self-setup: auth, config, bucket, secret, deploy, auto-start. Idempotent. |
| `scripts/relay_poller.mjs` | Home-side long-poll poller. Zero npm dependencies. |
| `scripts/relay_start.ps1` | Detached launcher; single instance via the lock file. |
| `scripts/relay_smoke.mjs` | Real-runtime smoke: local workerd (`wrangler dev`) or `--live <url>`. |

## Endpoints

| Route | Auth | Behavior |
|---|---|---|
| `GET /healthz` | none | `200 {"ok":true}` — setup and smoke liveness. |
| `GET /api/v1/ws` | none | Upgrade to WebSocket into the Mailbox DO (edge does not verify the bearer — park-catch-all threat model). Soft cap: 32 concurrent sockets → `429` beyond. Auto-pong via `setWebSocketAutoResponse`. Nudge frames contentless; bearer gates every refetch. |
| `POST /publish` | secret | JSON body `{"event":"changed"}` or `{"event":"reload"}` → `200 {"ok":true,"clients":<n>}`; unknown event → `400`; bad secret → `401 {"ok":false,"error":"unauthorized"}`. Broadcast = iterate `ctx.getWebSockets()`, `ws.send(JSON.stringify({event}))`. **Zero `ctx.storage` writes on the publish path** — quota invariant. Debounced 1500 ms (collapse bursts; `reload` outranks `changed`). |
| `POST /work?wait=<ms>` | secret | Long-poll claim: `200` request envelope, or `204`. `wait` clamps to `POLL_WAIT_MAX_MS`. |
| any other method+path | none | The app's bearer auth is the gate (same threat model as the quick tunnel). Park, await, deliver. Over `MAX_BODY_BYTES` (90 MiB) → `413 {"ok":false,"error":"payload too large"}`. |
| `GET /body/<key>` | secret | Streams the R2 object; only `req/` + `resp/` prefixes are valid. |
| `POST /resp?id=<id>` | secret | Delivers the response: JSON envelope, or raw stream + `x-relay-meta`. Unknown id → `410`. |

Error bodies are exact JSON: `401 {"ok":false,"error":"unauthorized"}`;
`410 {"ok":false,"error":"relay expired"}`; `500 {"ok":false,"error":"relay internal error"}`;
`504 {"ok":false,"error":"relay deadline exceeded"}` (deadline expiry, to the browser).

## Load-bearing semantics

- **Claims are at-most-once — never re-execute.** A claim is terminal: a claimed item
  is never re-queued. If the poller dies mid-request, the browser gets the 504 at the
  deadline and the user retries. Re-delivery would re-EXECUTE a POST against the app
  (duplicate task creation) to save one visible retry — the wrong trade. This is why
  the poller's PID lock is a convenience, not a correctness mutex: two live pollers
  split claims, never duplicate one.
- **Lanes split claims; they never duplicate one.** `relay.json`'s `lanes` (1-8,
  default 3) is the number of concurrent claim loops inside the one poller process.
  Each lane owns its own poll and its own attempt counter, so a lane only ever holds
  one claim at a time and the mailbox hands each parked request to exactly one lane.
  `lane` (0-based) is in every log line, so a burst's spread across lanes is visible.
  `queued_ms` measures the mailbox wait (claim time minus park time) and `ms`
  measures the execution; the two together say where a slow request actually spent
  its time.
- **The 55 s deadline.** A parked request dies 55 s after park (`REQUEST_DEADLINE_MS`)
  and the browser receives the 504 body. The poller's localhost timeout is 5 s shorter,
  so the home leg gives up first and the deadline response reaches the browser.
- **768 KiB is the inline↔R2 cutover, both directions.** `INLINE_BODY_MAX_BYTES` =
  768 KiB raw → ≈1.0 MiB base64 → ≤~1.1 MB envelope, under the DO's 2 MB key+value cap
  with ≥45% headroom. Static assets and JSON responses ride the mailbox inline; voice
  uploads and large or unknown-length bodies stream through R2 (`req/<id>.bin`,
  `resp/<id>.bin`). The worker decides inbound sizing; the poller decides response
  sizing; the mailbox never touches body bytes.
- **KV is forbidden for the work queue.** Queue bookkeeping lives ONLY in the Durable
  Object's `ctx.storage` (SQLite-backed, strong consistency, free-plan-legal). Workers KV
  is eventually consistent and would break claim exclusivity. Storage keys: `seq`,
  `item:<id>`, `resp:<id>`.
- **Storage holds bookkeeping only; a restart drops unclaimed requests.** A stored
  record carries the id, the deadline and a claimed flag, plus the R2 key for a
  response body that lives in R2. Request and response content (headers, query,
  body) lives only in the mailbox instance's memory while the browser waits. A
  restarted mailbox deletes every unclaimed stored request and its `req/<id>.bin`,
  and keeps claimed records until the response or the deadline. Owner: `protocol.js`
  (`storedRequestRecord`, `storedResponseRecord`).
- **Header rules** (`protocol.js`): hop-by-hop drop lists in both directions;
  `content-length` is re-set from the true byte count; `accept-encoding` is forced to
  `identity` on the localhost leg (the home server never compresses); names are
  lowercased; values are preserved verbatim. Repeated names are joined by Headers
  iteration — the v1 limitation, documented not worked around (the app sets no
  repeated response headers).
  The poller sets `x-pa-relay-origin` to its `worker_base_url` on every home request,
  overwriting any inbound copy; the home app reads it through one function
  (`src/edge-trust.ts`).
- **Secret comparison**: both the presented `x-relay-secret` and `RELAY_SECRET` are
  SHA-256 hashed and the hex digests are compared with a constant-time comparator.
  The poller's secret arrives via the `VOICE_INBOX_RELAY_SECRET` env var; the worker's
  rides `wrangler secret put RELAY_SECRET`.

## Auth model (deploy credentials)

Token mode is primary; guided login is the fallback. Setup prints which mode it took.

- **Token mode** — active when `CF_RELAY_API_TOKEN` + `CF_RELAY_ACCOUNT_ID` both
  resolve; process env wins over `~/.pa/secrets.env`. Every wrangler child is then
  spawned with exactly `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` in a minimal
  child env. The stored OAuth of any account is never consulted and never disturbed.
  Setup runs `wrangler whoami` first and asserts the relay account id in its output —
  Cloudflare's docs document no env-token-over-OAuth precedence sentence, so the
  design verifies the account instead of trusting precedence.
- **Token recipe** (dashboard → My Profile → API Tokens → Create Token → Custom):
  exactly `Workers Scripts Edit` + `Workers R2 Storage Edit` + `Account Settings Read`,
  account-scoped to the relay account. DO class migrations ride `Workers Scripts Edit`;
  there is no standalone "R2" permission. No Zone permissions, no KV, no Tail.
- **Login mode** (fallback) — no token pair: setup runs guided `wrangler login` (the
  browser opens) and confirms with `whoami`. This is the single-account personal user's
  path. A half-set pair (one key present) falls back to login — it must never silently
  deploy to a guessed account.
- **No bare wrangler invocation.** Every wrangler child in repo scripts originates in
  one helper (`runWrangler`); `grep -n "spawn" scripts/relay_setup.mjs` proves it. A
  bare `npx wrangler deploy` in the relay tree could hit the wrong account's stored
  OAuth.

## Runtime state

`~/.pa/voice-inbox/` unless noted. Runtime state stays outside the repo.

| Path | Contents |
|---|---|
| `relay.json` | Poller config: `worker_base_url`, `home_base_url`, the three timing keys (`poll_wait_ms`, `request_deadline_ms`, `localhost_timeout_ms`), the two nudge-loop keys (`nudge_poll_ms`, `publish_debounce_ms`), optional `lanes` (concurrent claim loops, 1-8, default 3; 1 = one loop), `claim_mode` (`long` default, `short`, or `adaptive`), `short_poll_interval_ms` (integer 1000-60000, default 5000) and `adaptive_hot_ms` (integer 60000-3600000, default 600000; used only by `adaptive`). Out-of-range or malformed values fall back to the default. Written by setup. |
| `relay-poller.lock` | PID + timestamp; liveness-checked, a dead holder's lock is stolen. |
| `relay-poller-launcher.vbs` | Generated Task Scheduler launcher; sets `CurrentDirectory` to the package dir first. |
| `logs/relay-poller.log` | One JSONL line per proxied request: `{ts, id, method, path, status, ms, bytes, lane, queued_ms}`. |
| `logs/relay-poller.err` | Human progress and failures (the launcher's stderr redirect). |
| `~/.pa/secrets.env` | `VOICE_INBOX_RELAY_SECRET` (poller↔worker shared secret); `CF_RELAY_API_TOKEN` + `CF_RELAY_ACCOUNT_ID` (deploy credentials, optional). |
| `relay/wrangler.toml.live` (in repo dir) | Generated deploy config; gitignored. Carries the worker + bucket names, never a secret value. |

## Free-tier budget

Verified against Cloudflare's published limits (2026-09-07). Idle cost fits one relay
per account with the tightest margin being DO duration.

| Limit | Free value | Relay use |
|---|---|---|
| Workers requests | 100k/day | 86,400 s / 25 s ≈ 3,456 idle polls/day per lane (3 lanes ≈ 10.4k, ~10%) |
| Workers CPU | 10 ms/request | Envelope-only materialization; bodies are stream pass-through |
| DO duration | 13,000 GB-s/day | A continuously long-polled singleton ≈ 10,800 GB-s/day (~83%, single occupancy) |
| DO storage | key+value ≤ 2 MB | Inline envelopes ≤ ~1.1 MB |
| R2 | 10 GB-month; 1M Class A + 10M Class B ops/month; egress free | Idle cost zero; realistic use thousands of ops |
| workers.dev | 100k req/day, subdomain registered in the dashboard | No CLI command exists — setup guides the one-time step |
| WS connections | 32 concurrent sockets per DO | Hibernating DO + auto-pong; zero storage writes on publish |
| WS publish rate | debounced 1500 ms | `ctx.getWebSockets()` fanout; zero storage writes |
| Workers requests (second relay) | 100k/day shared per account | A second relay MUST short-poll: `claim_mode: "short"` at 5 s ⇒ 17,280 requests/day (one lane), near-zero DO duration — UNVERIFIED until a 24 h dashboard read |

Two relays fit one free account only because the second short-polls. A
short-poll relay sends `wait=0` every 5 s and sleeps between empty polls, so
the Durable Object is awake for milliseconds per poll instead of parking
continuously. That budget is UNVERIFIED until a 24 h dashboard read after the
second relay goes live.

`claim_mode: "adaptive"` is for a relay that is idle most of the day: it
short-polls (as above) until a poll claims a request, then long-polls for
`adaptive_hot_ms` (default 10 min, extended by each further claim), then drops
back to short-polling. Only a claimed request heats it; empty polls, errors and
401s never do. The first request after a quiet spell can wait up to one
`short_poll_interval_ms`. Each switch logs one line to the poller's stderr.

Escape hatch if Cloudflare tightens the duration cap: switch the poller to
short-poll (2 s interval ≈ 43k requests/day, duration ~0). Built: `claim_mode`
in `relay.json`.

## Auto-start

Setup registers `PA-VoiceInbox-RelayPoller` (Task Scheduler, current user, no admin):
a 1-minute ensure-running tick that runs `scripts/relay_start.ps1` window-hidden
through a generated VBS launcher. The start script is idempotent — the tick is a no-op
while the poller is healthy. Verify liveness via the log files, never via the
launcher's exit code (the machine's detached-launcher rule). Non-Windows platforms
skip registration; run `node scripts/relay_poller.mjs` under your own supervisor.
On macOS: `pa svc start relay` (the `pa` LaunchAgent arm).

## Relay for another machine

A second machine (for example a work laptop) can front its own localhost app
through its own relay Worker. Provisioning runs ONLY in the personal home, so
the deploy credentials never leave it:

```powershell
node scripts/relay_setup.mjs --provision-only --name <worker-name> --home-port <port>
```

The command deploys a new, independent Worker (own bucket, own secret), checks
`/healthz`, and writes `~/.pa/voice-inbox/relay-provision/<name>/` with two
files: `relay.json` and `secrets.env.fragment`. Copy both to the serving
machine's `~/.pa/voice-inbox/` (merge the fragment's `VOICE_INBOX_RELAY_SECRET`
line into that machine's `secrets.env`), then delete the folder. The serving
machine holds only the bundle — no Cloudflare credentials.

Provisioned relays short-poll: the bundle's `relay.json` arrives with
`"claim_mode": "short"` and a 5 s interval, so the second relay stays inside
the free tier (see Free-tier budget). The worker name refuses the Personal
relay's and the gateway's names, so a typo cannot overwrite either deployment.

Self-setup: unchanged steps, one added sentence that `relay_setup.mjs` deploys the
WS-capable worker.

### Updating a deployed relay Worker

To ship new relay code to a Worker that is already deployed, use the code-only
update mode. Run it in the tree that holds that Worker's live config
(`relay/wrangler.toml`, or `relay/wrangler.<name>.toml` for a provisioned relay):

```powershell
node scripts/relay_setup.mjs --update-code --name <worker-name>
```

It signs in as setup does, runs one `wrangler deploy` with that live config, and
polls `/healthz`. It never writes or edits a file, creates a bucket, generates or
stores a relay secret, writes `relay.json` or a provisioning bundle, or touches a
scheduled task or the poller. It refuses an omitted `--name`, a combination with
`--provision-only` or `--home-port`, the gateway's name, a name with no live config
in the tree, a live config that sets `RELAY_SECRET` as a plain variable, and a
config that does not deploy `worker.js`. Every refusal happens before sign-in.

The proof is two lines. The command prints `relay answers — live` and then
`[update] Done.`. After that, the unchanged poller with its unchanged secret must
still claim work: an unauthenticated `GET /api/v1/me` through the relay answers
401 from the home app. The full proof steps are in `docs/voice-inbox-operations.md`.

A deploy resets the mailbox: requests parked at that moment fail once and are retried,
and WebSocket connections reconnect. Rollback is a redeploy of the previous code with
the same command. The older code tolerates the new record shape; a request parked at
that moment reaches the poller as an empty request and replays as one unauthenticated
read of the home page.

## Cloud gateway

The gateway Worker (`relay/gateway.js`, codec `relay/gateway-protocol.js`) fronts Google sign-in and the pass door — the short-lived sign-in pass each enrolled machine verifies — for every enrolled instance. Its contracts and ops live in `relay/GATEWAY.md`. The codec is shared with vi: vi's public pass door imports it.

Known gap: a fresh `relay_setup.mjs` run on a NEW Cloudflare account deploys without the SQLite Durable Object (DO) migration — `16d043a` removed the block from the deploy template, and self-setup still needs it added back. Tracked as an open item in `BACKLOG.md`.

Setup gotchas:

- The provisioning-generated `wrangler.<name>.toml` carries the template's stale "migrations must not be added" comment above a migrations block provisioning DID add. Count non-comment line-anchored `^\[\[migrations\]\]` headers, never substrings. Never "clean up" the generated config per that comment.
- workerd rejects a Worker ENTRY module's scalar named exports at boot. Protocol constants live in `gateway-protocol.js`; the entry exports functions/default only.
- `enrol`/`unenrol` are the ONLY writers of the gateway KV `instances` index. The enrol-token precheck in `gateway_setup.mjs` is load-bearing: `appendToSecretsEnv` silently skips duplicates, so removing it reintroduces the "hash replaced with a token the machine never receives" defect.
- Any gate that spawns `relay_setup.mjs` or `gateway_setup.mjs` runs with Cloudflare credentials and home dirs sandboxed (`~/.pa/secrets.env` holds a live token). The running Personal poller executes `scripts/relay_poller.mjs` and `relay/protocol.js` from the live tree on any restart — edits to either must be one-write replacements proven on a copy first.

## Restarting the poller

There is no poller stop script. A restart is: check the relay is idle, stop the
poller by its lock file's pid, start it again, then confirm the new start line.
The procedure changes the lane count with no server restart and no Worker deploy.

```powershell
Get-Content "$env:USERPROFILE\.pa\voice-inbox\logs\relay-poller.log" -Tail 3   # proceed only if the newest line is > 30 s old
$lock = Get-Content "$env:USERPROFILE\.pa\voice-inbox\relay-poller.lock" -Raw | ConvertFrom-Json
Stop-Process -Id $lock.pid -Force
powershell -ExecutionPolicy Bypass -File "<repo>\projects\voice-inbox\scripts\relay_start.ps1"
Get-Content "$env:USERPROFILE\.pa\voice-inbox\logs\relay-poller.log" -Tail 2   # expect {"ts":...,"event":"start","pid":...,"lanes":N}
node "<repo>\projects\voice-inbox\scripts\relay_smoke.mjs" --live https://<personal-relay-worker>.workers.dev   # expect RELAY SMOKE OK (mode=live)
```

`Stop-Process -Force` runs no signal handler, so up to N in-flight claims become
504s at 55 s. That is why the first line checks for an idle relay. The scheduled
task's one-minute tick also relaunches the poller when the manual start is skipped.

The lane count lives in `~/.pa/voice-inbox/relay.json` (`"lanes": N`; absent = 3).
Start at `"lanes": 1`, collect at least 30 minutes of operator use, then set
`"lanes": 3` and restart. The rollback is `"lanes": 1` and restart: one loop is
behaviourally today's poller, and the log keeps the two new keys.

## Toolchain pin

`wrangler@4.129.0`, pinned in `relay_setup.mjs` and `relay_smoke.mjs`
(`WRANGLER_PIN` / `WRANGLER_VERSION`) and in the docs. Re-pin policy: a deliberate
one-line bump in both scripts plus this README, never a bare `wrangler@latest` —
deploy-tooling drift must be a decision. `compatibility_date` bumps in the same edit
if a newer wrangler rejects the pinned date.

## Gates

```
npm test -- protocol.test.mjs        # pure units: mailbox model, headers, envelopes, base64, §1.6 pins
npm test -- ws-broker.test.mjs       # broker units: upgrade→101, publish fan-out, cap→429, zero-storage-write publish, restart survival
node scripts/relay_smoke.mjs         # local real-runtime smoke (wrangler dev; no Cloudflare account), incl. S10 ws-nudge, S11 relay-origin-stamp and S12 storage-at-rest
node --test relay/test/mailbox-at-rest.test.mjs   # real Mailbox class over a shared fake storage: no content stored, restart drops unclaimed
node scripts/relay_smoke.mjs --live <stable-url>   # live smoke; ENFORCES median added latency <= 1000 ms
node scripts/relay_nudge_e2e.mjs     # E2E nudge through real server + relay + poller (integration; runs post-deploy, §4 step 4)
```

The compile gate before any live deploy: copy `wrangler.toml.example` to
`wrangler.toml`, then `npx -y wrangler@4.129.0 deploy --dry-run --outdir relay/dryrun` in
`relay/`. The smoke prints `RELAY SMOKE OK (mode=local|live)` and exits 0 on success;
any failure names the scenario and exits 1.

The three unit gates are pure logic and share NO wire with each other's subjects: a
worker↔poller contract mismatch (claim method, header name, envelope shape) passes all
of them green. The smoke is the only gate that runs the real seam — treat it as
mandatory before any deploy, never optional.

## Can-fail proofs

**Proof**: (a) delete `webSocketMessage` → ws-broker ping case fails; (b) make
`#opPublish` do one `storage.put` → the zero-writes pin fails; (c) E2E: neuter
`handlePublish` to return before fanout → S10/E2E fail. Each reverted + green.

- Delete `webSocketMessage` from worker.js → the ping→pong case in ws-broker.test.mjs fails
  (no pong sent on receive), revert + green.
- Add `storage.put` in `#opPublish` → the zero-writes pin fails (quota invariant), revert + green.
- neuter `handlePublish` → S10/E2E fails at publish stage, revert + green.
- S12 inert-check: point the scan at a folder that does not exist → the smoke fails
  with `S12: control not found`, so a scan that sees nothing cannot pass. Revert + green.
- Storage-at-rest tests run red against the pre-change code: the moved shape tests and
  `mailbox-at-rest.test.mjs` fail there (96 tests, 14 failing) and pass after the change.
- Update mode: its tests run red against the pre-change setup script (96 tests,
  14 failing) and pass after the change.

The three unit gates are pure logic and share NO wire with each other's subjects: a
worker↔poller contract mismatch (claim method, header name, envelope shape) passes all
of them green. The smoke is the only gate that runs the real seam — treat it as
mandatory before any deploy, never optional.

## Fallback and retirement

The quick tunnel (`scripts/quick_tunnel.ps1`, ephemeral trycloudflare.com URL) is the
fallback path when workers.dev is unreachable from a network. The parked predecessor —
`worker/` (tunnel proxy) and `scripts/tunnel_up.ps1` — leaves the repo at relay
cutover; git history is its archive. Recovery on the fallback is: rerun
`quick_tunnel.ps1`, re-pair (the session dies with the old origin).
