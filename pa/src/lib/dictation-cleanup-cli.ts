/**
 * Dictation cleanup CLI (dictation-cleanup-v2, 2026-11-05).
 *
 * Reads stdin JSON { "text": string, "target_app"?: string }, calls
 * cleanupDictationText with env = process.env + loadSecrets(), prints JSON
 * { text, note } to stdout. Exit 0 always (including fallback outcomes).
 * Exit 3 on invalid stdin.
 *
 * `target_app` is optional (2026-11-06): the destination package the phone
 * captured at mic-press. Absent or non-string -> the DEFAULT formatting
 * profile, so a caller that never sends it behaves exactly as before.
 */

import { cleanupDictationText, type DictationCleanupOutcome } from './dictation-cleanup.js';
import { loadSecrets } from '../secrets.js';

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const stdin = Buffer.concat(chunks).toString('utf8');

  let text: string;
  let targetApp: string | undefined;
  try {
    const parsed = JSON.parse(stdin);
    text = parsed.text;
    if (typeof text !== 'string') throw new Error('text must be string');
    if (typeof parsed.target_app === 'string') targetApp = parsed.target_app;
  } catch {
    process.stderr.write('invalid stdin: expected JSON with string "text" field\n');
    process.exit(3);
  }

  const env = { ...process.env, ...(await loadSecrets()) };
  const outcome: DictationCleanupOutcome = await cleanupDictationText(text, { env, targetApp });

  process.stdout.write(JSON.stringify({ text: outcome.deliveredText, note: outcome.note }) + '\n');
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`cli fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});