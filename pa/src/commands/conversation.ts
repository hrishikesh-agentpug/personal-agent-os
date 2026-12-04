/**
 * `pa conversation mint` — mint a conversation lane (channel wave W1,
 * 2026-09-25; pwa-only since the telegram-elimination wave, WP-12).
 *
 * Lanes mint `0_<seq>` in ~/.pa/telegram-topic-names.json only — no external
 * call, no token. (The telegram mint arm — createForumTopic + TELEGRAM_* —
 * died with the bot at WP-12.)
 *
 * Mint-gate resolution (SPEC §1.2 + the §4.5 literal-false doctrine it
 * shares with the route_task.py twin): resolveMintChannel refuses a
 * 'telegram' request or any non-pwa configured default (exit 2), never
 * silently demotes; the literal-false rule lives ONCE there (verifier F3
 * reconciliation).
 */
import { loadConfig } from '../config.js';
import { mintConversation } from '../lib/conversation-mint.js';
import { resolveMintChannel } from '../lib/channels.js';

const USAGE = `Usage:
  pa conversation mint --name "<n>" [--description "<d>"]
      Mint a pwa conversation lane (0_<seq> in the topic-names registry).
      (--channel/--chat-id were telegram-era flags; the only mint channel is
      now pwa, scope '0'. An explicit --channel telegram refuses.)`;

function usageExit(): never {
  console.error(USAGE);
  process.exit(2);
}

interface MintOpts {
  name?: string;
  channel?: string;
  description?: string;
}

function parseMintOpts(args: string[]): MintOpts {
  const out: MintOpts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--name' && i + 1 < args.length) {
      out.name = args[++i];
    } else if (a === '--channel' && i + 1 < args.length) {
      // Kept for the honest-refusal edge: an explicit --channel value parses
      // and is then resolved (a 'telegram' request REFUSES below — it never
      // silently demotes). Any other value is a usage error.
      out.channel = args[++i];
    } else if (a === '--description' && i + 1 < args.length) {
      out.description = args[++i];
    } else if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      usageExit();
    }
  }
  return out;
}

async function mintCommand(args: string[]): Promise<void> {
  const opts = parseMintOpts(args);

  // The channels: block is the only config this command reads — a missing
  // or invalid config.yaml resolves as "no block" (inert defaults), so a
  // scratch PA_HOME still mints pwa lanes.
  const config = await loadConfig().catch((err: Error) => {
    console.warn(`[conversation] config unreadable (${err.message}); using channel defaults`);
    return undefined;
  });
  const block = config?.channels;

  if (opts.channel !== undefined && opts.channel !== 'telegram' && opts.channel !== 'pwa') {
    usageExit();
  }
  const requested = opts.channel as 'telegram' | 'pwa' | undefined;

  const channel = resolveMintChannel(requested, block);
  if (channel === null) {
    if (requested !== undefined) {
      console.error(`channel "${requested}" is disabled or no longer mints (post-telegram-elimination only 'pwa' mints)`);
    } else {
      console.error('no enabled channel can mint (only \'pwa\' mints; a non-pwa default_mint_channel refuses)');
    }
    process.exit(2);
  }

  if (!opts.name || !opts.name.trim()) {
    usageExit();
  }
  const name = opts.name.trim();

  try {
    const r = await mintConversation({ name, description: opts.description, channel: 'pwa', mintClass: 'user' });
    console.log(`${r.status} ${r.key} channel=${r.channel} name=${name}`);
    process.exit(0);
  } catch (err: any) {
    if (typeof err?.message === 'string' && err.message.startsWith('mint refused:')) {
      console.error(err.message);
      process.exit(2);
    }
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

export async function conversationCommand(args: string[] = process.argv.slice(3)): Promise<void> {
  const sub = args[0];
  if (sub === 'mint') {
    await mintCommand(args.slice(1));
    return;
  }
  usageExit();
}
