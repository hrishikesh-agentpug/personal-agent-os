#!/usr/bin/env node
/**
 * Dev/emergency pairing-code mint (AI-201 WP-B, §6) — bot-independent, so the
 * app never depends on a live bot change to be usable.
 *
 * Writes through pa's shared `pairing-codes` lib (WP-1.1, verifier F2) — the
 * ONE locked writer of the canonical pairing-codes.json array, same path the
 * bot's /pair handler, `pa pair`, and POST /api/v1/pair use. Until WP-1.1
 * this script kept its own UNLOCKED read-modify-rewrite copy and, worse,
 * reset a corrupt file to [] — it could both lose a racing mint and erase a
 * torn writer's pending codes. The lib's strict-parse rule means a corrupt
 * file now THROWS here and is left byte-identical.
 *
 *   node scripts/mint_pairing.mjs --user-id 424242 --chat-id -1001234567890 \
 *        [--first-name "Op"] [--ttl-minutes 10]
 *
 * TTL defaults to voice_inbox.pairing_ttl_minutes from ~/.pa/config.yaml
 * (10) — the lib's own resolver, not a local re-read. The code is identity
 * plumbing, not a secret: single-use, 10-minute TTL, sha256-hashed at rest
 * once exchanged (§6 states this explicitly).
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Same resolver the sibling entry points use (build.mjs/run-tests.mjs):
// this script lives at <repo>/projects/voice-inbox/scripts/, THREE levels
// below the repo root. pa/dist is CommonJS — createRequire, not import().
const repoRoot = join(__dirname, '../../..');
const requireCjs = createRequire(import.meta.url);

function paHome() {
  return process.env.PA_HOME || join(homedir(), '.pa');
}

/** The compiled pairing lib is a hard requirement — without it this script
 *  cannot lock, and an unlocked fallback would BE the F2 defect again. */
function loadPairingLib() {
  const p = join(repoRoot, 'pa/dist/src/lib/pairing-codes.js');
  if (!existsSync(p)) {
    console.error(`mint_pairing: ${p} missing — run \`npm run build\` in <repo>/pa first`);
    process.exit(2);
  }
  return requireCjs(p);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const userId = Number(args['user-id']);
  const chatId = Number(args['chat-id']);
  if (!Number.isInteger(userId) || userId <= 0) {
    console.error('usage: mint_pairing.mjs --user-id <telegram user id> --chat-id <chat id> [--first-name N] [--ttl-minutes N]');
    process.exit(2);
  }
  if (!Number.isInteger(chatId) || chatId === 0) {
    console.error('usage: mint_pairing.mjs --user-id <telegram user id> --chat-id <chat id> [--first-name N] [--ttl-minutes N]');
    process.exit(2);
  }

  const pairing = loadPairingLib();
  const ttlMinutes = args['ttl-minutes'] !== undefined
    ? Number(args['ttl-minutes'])
    : pairing.resolvePairingTtlMinutes(join(paHome(), 'config.yaml'));
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1) {
    console.error('--ttl-minutes must be a positive integer');
    process.exit(2);
  }

  const entry = pairing.appendPairingCode({
    principal: userId,
    chatId,
    firstName: typeof args['first-name'] === 'string' ? args['first-name'] : null,
    ttlMinutes,
    pairingPath: join(paHome(), 'voice-inbox', 'pairing-codes.json'),
  });

  console.log(`PAIRING CODE: ${entry.code}`);
  console.error(`minted for user ${userId}, chat ${chatId}, expires ${entry.expires_at} (${ttlMinutes} min)`);
}

try {
  main();
} catch (e) {
  console.error(e?.message ?? e);
  process.exit(1);
}
