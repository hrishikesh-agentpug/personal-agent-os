#!/usr/bin/env node
// Page sink for the flow E2E world (WP-10): PA_FLOW_NOTIFY_CMD and PA_PUSH_FLOW_NOTIFY_CMD are
// `node page-recorder.mjs --pages-file <W>/pages.jsonl`, with the `pa notify` arguments appended
// (--subject S --body-file F --severity V --dedup-key K). One JSON line per page is appended.
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const pagesFile = opt('--pages-file');
if (!pagesFile) { process.stderr.write('page-recorder: --pages-file missing\n'); process.exit(2); }
let body = '';
const bodyFile = opt('--body-file');
if (bodyFile) { try { body = readFileSync(bodyFile, 'utf8'); } catch { body = ''; } }
appendFileSync(pagesFile, `${JSON.stringify({
  at: new Date().toISOString(),
  subject: opt('--subject') ?? '',
  severity: opt('--severity') ?? '',
  failed: args.includes('--failed'),
  dedupKey: opt('--dedup-key') ?? '',
  body,
})}\n`);
