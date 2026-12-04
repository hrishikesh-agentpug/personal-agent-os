# Agentic Brain — voice-inbox edge relay (`relay/`)

Auto-loads on reads under `relay/`. Parent brain: `projects/voice-inbox/CLAUDE.md`.

## § Edge relay

- Long-poll pull relay on the user's own Cloudflare account. Claims at-most-once — never re-execute; work queue in the DO only — KV forbidden. Detail + gotchas: `relay/README.md` + ops doc.
- **Storage at rest**: DO storage never holds request or response content, only bookkeeping (id, deadline, claimed, R2 key); a restarted mailbox deletes unclaimed stored requests (owner `relay/protocol.js` `storedRequestRecord`/`storedResponseRecord`). Proof: smoke S12 + `relay/test/mailbox-at-rest.test.mjs`. Redeploy code with `relay_setup.mjs --update-code --name <worker>` only — never full setup or provisioning (README "Updating a deployed relay Worker").
- **Edge trust**: the poller stamps `x-pa-relay-origin` (owner `relay/protocol.js`); `src/edge-trust.ts` `edgeFactsOf` is the ONE reader — consumers import the name, never a literal; the poller overwrites inbound copies (a direct client may add the stamp — it only restricts that client); "via relay" is the only provable remote fact; a loopback socket proves nothing. Consumers: SSO start authority (F2), `/pair` 404-before-loopback, the D7 gates, request-log `via` (LAST key).
- **D7**: relay-stamped requests get exactly `403 {"ok":false,"error":"private network required"}` (`PRIVATE_NETWORK_REQUIRED`, `src/routes.ts`) on settings passwords/TOTP — role gate FIRST, stamp gate second; the client copy says passwords and login codes open only over the private connection (a stamp a direct client adds restricts only that client).
- **Pass door**: `POST /api/v1/auth/pass` is the third door into the allowlist→tenant→session seam; its check order lives in the cloud-gateway SPEC (contract 6, `plans/2026-11-17-cloud-gateway-briefs/SPEC.md` — archived; not in this repo); every refusal is the identical 401 `pass refused` logged once with its reason code; `bootSec` closes replay across restarts.
- **Owner link**: lives ONLY in the gateway enrol index (`gateway_setup.mjs enrol --owner`, personal home only) — never in vi config or the descriptor (a leftover `owner:` line is inert).

## § Relay tests

- **Relay `.mjs` tests**: scoped runs need the full `<file>.test.mjs` basename for `npm test --` (a bare stem matches nothing); a suite opening a `node:http` server at module top level needs a top-level `after()` close (else it finishes green and hangs ~180 s); behavioral probes import the LIVE module from a scratch driver with injected deps + temp `PA_HOME` — only mutation can-fails need the copied tree + `node_modules/yaml` beside it; `relay_smoke.mjs`: run to a file, gate on the OK line, kill the wrangler chain by captured PID (a hung first boot never reaches waitHealthy's 180 s fail path).
