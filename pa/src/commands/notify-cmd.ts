import { readFile } from 'fs/promises';
import { notifyUser, resolveNotifyTopic } from '../lib/notify.js';
import { CONVERSATION_KEY_RE, type DeliveryCallOpts } from '../lib/operator-output.js';
import { loadSecrets } from '../secrets.js';

/** `pa notify` test seam — carried straight into notifyUser's demux opts so a
 *  caller can pin transport spies (cardFn/sendTelegramFn) instead of touching
 *  the network or a real card subprocess. */
export interface NotifyCommandDeps {
  delivery?: DeliveryCallOpts;
}

/**
 * `pa notify` CLI — thin wrapper around notifyUser (which routes through
 * deliverOperatorOutput — the demux).
 *
 * `--topic-thread <v>` (2026-09-26, W3 WP-2, spec §1.9):
 *  - `<chatId>_<threadId>` (incl. `0_<seq>`) ⇒ a conversation key — demuxed,
 *    so telegram keys AND pwa lanes both work.
 *  - bare integer ⇒ thread-only override on the resolved alerts chat
 *    (byte-identical to pre-W3).
 *  - anything else ⇒ parse error, exit 2.
 *
 * Exit codes:
 *  0 — notifyUser returned (sent or suppressed)
 *  1 — unreachable (notifyUser never throws)
 *  2 — argument parse error
 */
export async function notifyCommand(args: string[] = process.argv.slice(2), deps?: NotifyCommandDeps): Promise<void> {
  // CLI invocations don't auto-load secrets.env. Load them into process.env
  // now so PA_ALERTS_CHAT_ID etc. are available to notifyUser's lazy resolvers.
  const secrets = await loadSecrets();
  for (const [k, v] of Object.entries(secrets)) {
    if (!(k in process.env)) process.env[k] = v;
  }

  const subjectIdx = args.indexOf('--subject');
  const bodyIdx = args.indexOf('--body');
  const bodyFileIdx = args.indexOf('--body-file');
  const bodyStdinIdx = args.indexOf('--body-stdin');
  const dedupKeyIdx = args.indexOf('--dedup-key');
  const topicThreadIdx = args.indexOf('--topic-thread');
  const severityIdx = args.indexOf('--severity');
  // --failed (2026-12-10): the card arrives failed, so the phone rings for it (release-flow pages).
  const failed = args.includes('--failed');

  if (subjectIdx === -1 || !args[subjectIdx + 1]) {
    console.error('Error: --subject <s> is required');
    process.exit(2);
  }

  const subject = args[subjectIdx + 1];
  const bodySources = [
    bodyIdx !== -1 ? 'arg' : null,
    bodyFileIdx !== -1 ? 'file' : null,
    bodyStdinIdx !== -1 ? 'stdin' : null,
  ].filter(Boolean);

  if (bodySources.length > 1) {
    console.error('Error: only one of --body, --body-file, --body-stdin may be specified');
    process.exit(2);
  }

  let body = '';
  if (bodyIdx !== -1) {
    body = args[bodyIdx + 1] ?? '';
  } else if (bodyFileIdx !== -1) {
    const filePath = args[bodyFileIdx + 1];
    if (!filePath) {
      console.error('Error: --body-file requires a path argument');
      process.exit(2);
    }
    try {
      body = await readFile(filePath, 'utf8');
    } catch (err: any) {
      console.error(`Error: cannot read --body-file ${filePath}: ${err.message}`);
      process.exit(2);
    }
  } else if (bodyStdinIdx !== -1) {
    body = await readStdin();
  } else {
    console.error('Error: one of --body, --body-file, --body-stdin is required');
    process.exit(2);
  }

  const dedupKey = dedupKeyIdx !== -1 ? args[dedupKeyIdx + 1] : undefined;
  const topicThreadArg = topicThreadIdx !== -1 ? args[topicThreadIdx + 1] : undefined;
  const severity = severityIdx !== -1 ? args[severityIdx + 1] as 'info' | 'warn' | 'error' : undefined;

  if (severity && !['info', 'warn', 'error'].includes(severity)) {
    console.error('Error: --severity must be info, warn, or error');
    process.exit(2);
  }

  // --topic-thread is grammar-extended (one flag, two shapes — spec §1.9):
  // a <chatId>_<threadId> key sets opts.conversation (channel reach: telegram
  // keys and `0_<seq>` pwa lanes); a bare integer keeps the THREAD-only
  // override on the resolved alerts chat (today's semantics byte-identical);
  // anything else (incl. a missing value) is a parse error. The old env-only
  // chat getter returned '' on deployments whose PA_ALERTS_CHAT_ID lives in
  // secrets.env, so the chat still comes from the secrets-aware resolver.
  let topic: { chat_id: string; thread_id: number } | undefined;
  let conversation: string | undefined;
  if (topicThreadIdx !== -1) {
    if (topicThreadArg !== undefined && CONVERSATION_KEY_RE.test(topicThreadArg)) {
      conversation = topicThreadArg;
    } else if (topicThreadArg !== undefined && /^-?\d+$/.test(topicThreadArg)) {
      const resolved = await resolveNotifyTopic();
      topic = { chat_id: resolved.chat_id, thread_id: parseInt(topicThreadArg, 10) };
    } else {
      console.error('Error: --topic-thread must be an integer thread id or a <chatId>_<threadId> key');
      process.exit(2);
    }
  }

  const result = await notifyUser(subject, body, {
    dedupKey,
    ...(topic ? { topic } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    skillName: 'pa-notify',
    ...(failed ? { failed: true } : {}),
    ...(deps?.delivery ? { delivery: deps.delivery } : {}),
    severity,
  });

  if (result.sent) {
    // pwa arm prints the created card's task id; the telegram arm keeps the
    // bare line byte-identical (result.taskId is card-only).
    console.log(result.taskId ? `Alert sent (pwa card ${result.taskId}).` : 'Alert sent.');
  } else if (result.suppressed) {
    console.log(`Alert suppressed (dedup).`);
  } else {
    console.log(`Alert not sent (missing token or delivery failure).`);
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}
