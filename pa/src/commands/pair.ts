/**
 * `pa pair [--ttl <min>]` — mint a voice-inbox pairing code without
 * Telegram (telegram-optional-channel wave 5, plan §9). Writes the same
 * pairing-codes.json the bot's `/pair` DM command and `POST /api/v1/pair`
 * write — the shared lib (pa/src/lib/pairing-codes.ts) owns the locked
 * append for all three.
 *
 * The minted entry stores the operator principal in `telegram_user_id`
 * (PA_OPERATOR_USER_ID — a digit value stores as a number, verbatim
 * otherwise; on telegram-less installs `telegram_chat_id` is 0). Runs under
 * EVERY bot mode — under telegram enabled it is a harmless superset of the
 * DM `/pair` path, never a refusal arm.
 *
 * Exit 2 when the principal is unresolvable — a pairing code bound to no
 * operator would mint a tenant for nobody.
 */
import {
  appendPairingCode,
  pairingCodesPath,
  resolveOperatorPrincipal,
  resolvePairingTtlMinutes,
} from '../lib/pairing-codes.js';

const USAGE = 'Usage: pa pair [--ttl <minutes>]  Mint a one-time voice-inbox pairing code.';

export function pairCommand(args: string[] = process.argv.slice(2)): number {
  let ttlArg: number | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--ttl' && i + 1 < args.length) {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1) {
        console.error(USAGE);
        return 2;
      }
      ttlArg = n;
    } else if (args[i] === '--help' || args[i] === '-h') {
      console.log(USAGE);
      return 0;
    } else {
      console.error(USAGE);
      return 2;
    }
  }

  const principal = resolveOperatorPrincipal();
  if (principal === null) {
    console.error('PA_OPERATOR_USER_ID not set (env or secrets.env) — pairing needs the operator principal.');
    return 2;
  }

  // The TELEGRAM_CHAT_ID env/secrets fallback died with the bot at WP-12 —
  // chat_id is always 0 now (field stays numeric for shape stability).
  const chatId = 0;

  const ttlMinutes = ttlArg ?? resolvePairingTtlMinutes();
  const storedPrincipal = /^\d+$/.test(principal) ? Number(principal) : principal;
  const entry = appendPairingCode({
    principal: storedPrincipal,
    chatId,
    ttlMinutes,
    pairingPath: pairingCodesPath(),
  });

  console.log(`Pairing code: ${entry.code} (expires in ${ttlMinutes} minutes)`);
  console.log(`principal: ${principal}`);
  return 0;
}
