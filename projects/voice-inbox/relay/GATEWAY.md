# GATEWAY.md — the cloud gateway Worker

The gateway (`relay/gateway.js`, Worker name `pa-gateway`) brokers Google
sign-ins for every enrolled voice-inbox instance. It answers one directory
question — which machines can this person open, and as which identity — and
mints short-lived passes the machines verify themselves.

## What the gateway owns, and what it does not

The gateway owns sign-in orchestration, the instance directory, and pass
minting. The machines stay the authority: every machine checks each pass
against its own allowlist and its own pinned key before it opens anything
(contract 6 of the wave spec). A pass is worthless at a machine whose
allowlist does not name the identity inside it.

The gateway never holds home sessions, never stores Google refresh tokens,
and never edits a descriptor or the enrol index. It only reads the enrol
index and stores whole descriptors at `desc:<instance_id>`.

## Route table

| Route | Behaviour |
|---|---|
| `GET /healthz` | `200 {"ok":true}` — always answers, even unconfigured. |
| `GET /` | Session with 0 destinations: no-access page. 1: `302 /start?dest=<id>&return=web`. More: picker page. No session: landing page. |
| `GET /start` | Params `return` (`web` default or `app`), `dest`, `app_challenge` (required iff `return=app`), `hint`. Makes state, PKCE verifier, jti; the nonce is bound to `dest + jti` for dest flows. `302` to Google with `prompt=select_account` only when there is no `login_hint`. Bad params: 400 error page. |
| `GET /callback` | Verifies the flow cookie and state, exchanges the code, checks the id_token claims (aud/azp, iss, exp, `email_verified`, nonce), merges the identity into the session (max 4, newest first). With a destination: the directory must contain it with `sign_in_email` equal to the new identity — mint the pass (web: result page; app: `302 /app/return?code=<handoff>`). Without: no-access, or a `302 /start?...&hint=` when exactly one destination is visible, or the picker. |
| `GET /app/return` | Browser fallback page when the app link was not handed to the app: a link to the `intent://` URI. Code validated `/^[A-Za-z0-9_-]{20,8192}$/`, else 400. |
| `POST /api/app/redeem` | `{code, verifier}`: opens the hand-off, checks expiry and `SHA-256(verifier)`, mints a dir token and returns the directory computed now. Anything else: `401 {"ok":false,"error":"handoff refused"}`. |
| `GET /api/directory` | Bearer dir token or the session cookie: `200 <directory>`. Otherwise `401 {"ok":false,"error":"unauthorized"}`. |
| `POST /api/instances/<id>/descriptor` | Enrol-token publish (SHA-256 hex compared constant-time). Unknown instance or bad token: 401. Path id ≠ body id or invalid descriptor: 400. Origins not in the instance's enrolled `origins`: `400 {"ok":false,"error":"descriptor origin not enrolled"}`, KV untouched. Success: stores `desc:<id>`, `200 {"ok":true}`. Never writes `instances`. |
| `GET /.well-known/assetlinks.json` | App-links statement when `APP_PACKAGE` and `APP_CERT_SHA256` are set; else 404. |
| `POST /signout` | Clears the session cookie, `303 /`. |
| anything else | `404 {"ok":false,"error":"not found"}` |

Every page is plain HTML with no script; auto-navigation uses a meta refresh.
HTML responses carry `content-type: text/html; charset=utf-8`,
`cache-control: no-store`, a `default-src 'none'` CSP, `x-frame-options:
DENY`, and `referrer-policy: no-referrer`. No route sends CORS headers —
the browser shell never calls the gateway API and the APK calls it natively.

## Secrets and vars

Secrets (`wrangler secret put`): `GOOGLE_CLIENT_SECRET`,
`PASS_SIGNING_JWK` (private EC P-256 JWK JSON), `GATEWAY_HMAC_KEY` (64 hex),
`HANDOFF_AES_KEY` (64 hex). A route whose secret is missing answers
`503 {"ok":false,"error":"gateway not configured"}`; `/healthz` always works.

Vars: `GOOGLE_CLIENT_ID`, `PASS_KID`, `APP_PACKAGE`,
`APP_CERT_SHA256` (comma-separated colon-hex fingerprints). Optional
`GATEWAY_TEST_MODE` plus the test-only `GOOGLE_AUTH_URL`, `GOOGLE_TOKEN_URL`
and `GATEWAY_TEST_ENROL_INDEX` are IGNORED unless `GATEWAY_TEST_MODE === '1'`.
Never set any of them on a live config.

## KV keys (namespace bound as `DIRECTORY`)

`instances` — the enrol index. One JSON document:
`{"v":1,"instances":[{"instance_id","enrol_sha256","enrolled_at","origins","owner"}]}`.
Only `scripts/gateway_setup.mjs`, run in the personal home, writes it. The
gateway never writes it.

`origins` (1..4 normalized origins per entry) is the origin pin: the operator
enrolled exactly these hosts from the personal home, so a stolen enrol token
on a serving machine cannot point people's passes and identity tokens at
another host. The pin is re-checked at directory read time, so narrowing it
takes effect without a republish.

`owner` (a lowercase email per entry) is the owner link: the person of record
who sees the instance in the directory (for example, the personal Gmail sees
Work). It lives ONLY here — never in instance config, never in a descriptor,
which is refused as `unknown-key:owner` — so a compromised serving machine or
a stolen enrol token cannot move it. A missing or invalid `owner` simply
gives that instance no owner link; grants still apply.

`desc:<instance_id>` — the latest published descriptor, written ONLY by the
descriptor route. Directory assembly reads `desc:<id>` for ENROLLED ids only
(never a KV list), so a stale `desc:<id>` left by an unenrol is never read.

`gateway_setup.mjs unenrol --instance <id>` (personal home only) writes the
index without the entry FIRST — from then on the instance's enrol token gets
401 and every directory drops it — and only then deletes `desc:<id>`. It ends
no session: sessions live on the machine until expiry or a `jwt-secret`
rotation there.

## Threat model

What a compromised gateway alone can and cannot do:

| Attacker holds | Outcome |
|---|---|
| The gateway signing key or the Worker code, and no person signs in | No entry. A Google-signed token for an allowlisted person cannot be made. |
| The directory store | No entry. An added email fails the machine's own allowlist. |
| Full gateway control while an allowlisted person signs in | That one sign-in can be hijacked until its session expires. The gateway serves the page that runs the flow. Not closable. |
| The Cloudflare account, while someone is on the relay fallback | Traffic and session tokens in transit are readable at the Worker. This exists today and is not created by the wave. |

Key and credential compromise, one row each (machines stay the authority):

| Attacker holds | Can | Cannot |
|---|---|---|
| `PASS_SIGNING_JWK` | Sign passes | Enter any machine: the machine needs a Google-signed token whose nonce binds that exact audience and jti, for an allowlisted email |
| `GATEWAY_HMAC_KEY` | Forge gateway session cookies and dir tokens, reading any email's directory | Mint a pass (needs a fresh Google token at the callback) |
| `HANDOFF_AES_KEY` | Open an intercepted hand-off code and race the app to redeem the pass inside at the machine — one session, on that one machine, for about two minutes | Use a code without the app's PKCE verifier; reach a code it never saw |
| One instance's enrol token | Publish that instance's descriptor (grants, labels) within its pinned origins | Redirect anyone to a non-enrolled host; touch another instance's descriptor; change any owner link |
| `GOOGLE_CLIENT_SECRET` | Exchange an authorization code intercepted at a registered redirect URI | Obtain a code without the victim's browser landing on a registered URI it controls |
| The Cloudflare account or the gateway Worker code | Serve script at the gateway origin; a visit by an allowlisted person can yield passes for every instance their signed-in Google accounts can enter (silent re-auth) | Reach any machine without such a visit. Mitigations: account 2FA, `rotate-key`, `jwt-secret` rotation on each home after a suspected compromise |

## Deploy, enrol, rotate

Deployment, enrolment, unenrolment and key rotation all run through
`scripts/gateway_setup.mjs` (this wave's WP-07), from the personal home only:
`deploy`, `enrol --instance <id> --origin <url>... [--owner <email>]`,
`unenrol --instance <id>`, `rotate-key`. Serving machines hold only their own
enrol token (`PA_GATEWAY_ENROL_TOKEN` in `secrets.env`), which authorizes
descriptor publishes within the pinned origins — never ownership.

## Gates

The scoped suites are `relay/test/gateway.test.mjs` (this Worker, over an
in-memory KV) and `relay/test/gateway-protocol.test.mjs` (the codec):

```
PA_BUILD_LOCK=0 PA_ALLOW_STALE_DIST=1 npm test -- gateway.test.mjs gateway-protocol.test.mjs
```

The dry run bundles the Worker without an account or deploy:

```
npx -y wrangler@<pinned> deploy --dry-run --outdir <scratch> --config wrangler.gateway.toml
```

The spec's derived gates live in `plans/<wave>/SPEC.md` section 7; the smoke
scenarios G1–G16 run through `scripts/gateway_smoke.mjs` (WP-09).
