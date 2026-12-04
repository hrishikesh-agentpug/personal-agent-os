import { readFile, unlink } from 'fs/promises';
import { notifyAttention, type AttentionOpts, type AttentionResult } from '../lib/attention.js';
import { isMemberRole, MEMBER_REFUSAL_TEXT } from '../lib/member-gate.js';
import { memberTenantId } from '../lib/member-scope.js';

/**
 * `pa ping` — fire the attention channel (Windows toast + operator private-chat
 * mirror + web push + pwa work-result card) for one "action needed" /
 * "response ready" event. RETIRED to opt-in
 * (2026-09-11, vi-08b2360d27b3): the channel no-ops unless
 * PA_ATTENTION_ENABLED=1 — otherwise both legs honestly report `disabled`
 * on stdout; the operator-facing channel is now the web app's own browser
 * notifications. The call is kept so a deliberate re-enable pages here too.
 * The worker-side finish lines (task_complete.py, task_input.py) and any skill
 * can call it; args are read from --payload-file (JSON, the injection-proof
 * path for model-authored copy) or inline --title/--body.
 *
 * Exit codes:
 *  0 — invoked correctly (even when a leg is disabled or fails; the JSON
 *      outcome on stdout carries the honest per-leg result)
 *  2 — argument parse error
 */
/** Test seams (member capabilities wave, 2026-11-30). */
export interface PingDeps {
  notify?: (title: string, body: string, opts?: AttentionOpts) => Promise<AttentionResult>;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export async function pingCommand(args: string[] = process.argv.slice(2), deps: PingDeps = {}): Promise<void> {
  // Member capabilities wave (2026-11-30): a member worker pings only her own
  // devices. --payload-file is refused BEFORE it is read: with --cleanup it
  // deletes the named file.
  const env = deps.env ?? process.env;
  const member = isMemberRole(env);
  const memberTenant = member ? memberTenantId(env) : undefined;
  if (member && (args.includes('--payload-file') || memberTenant === undefined)) {
    console.error(MEMBER_REFUSAL_TEXT);
    process.exitCode = 2;
    return;
  }

  const titleIdx = args.indexOf('--title');
  const bodyIdx = args.indexOf('--body');
  const payloadIdx = args.indexOf('--payload-file');
  const urlIdx = args.indexOf('--url');
  const pushUrl = urlIdx !== -1 ? args[urlIdx + 1] : undefined;
  const noToast = args.includes('--no-toast');
  const noPing = args.includes('--no-ping');
  const noWebPush = args.includes('--no-webpush');
  const noPwaCard = args.includes('--no-pwacard');
  const cleanup = args.includes('--cleanup');

  let title = '';
  let body = '';
  if (payloadIdx !== -1) {
    const payloadPath = args[payloadIdx + 1];
    if (!payloadPath) {
      console.error('Error: --payload-file requires a path argument');
      process.exitCode = 2;
      return;
    }
    try {
      const parsed = JSON.parse(await readFile(payloadPath, 'utf8')) as {
        title?: unknown; body?: unknown;
      };
      if (typeof parsed.title === 'string') title = parsed.title;
      if (typeof parsed.body === 'string') body = parsed.body;
    } catch (err: any) {
      console.error(`Error: cannot read --payload-file ${payloadPath}: ${err.message}`);
      process.exitCode = 2;
      return;
    }
    if (cleanup) {
      await unlink(payloadPath).catch(() => {});
    }
  } else if (titleIdx !== -1) {
    title = args[titleIdx + 1] ?? '';
    if (bodyIdx !== -1) body = args[bodyIdx + 1] ?? '';
  } else {
    console.error('Usage: pa ping --title <t> [--body <b>] | --payload-file <path.json> [--cleanup] [--no-toast] [--no-ping] [--no-webpush] [--no-pwacard]');
    process.exitCode = 2;
    return;
  }

  if (!title.trim()) {
    console.error('Error: --title (or payload.title) must not be empty');
    process.exitCode = 2;
    return;
  }

  const notify = deps.notify ?? notifyAttention;
  const result = await notify(title, body, member
    ? { toast: false, webPush: !noWebPush, pwaCard: false, pushTenantId: memberTenant, ...(pushUrl ? { pushUrl } : {}) }
    : {
        toast: !noToast,
        ping: !noPing,
        webPush: !noWebPush,
        pwaCard: !noPwaCard,
        ...(pushUrl ? { pushUrl } : {}),
      });
  console.log(JSON.stringify(result));
}
