#!/usr/bin/env node
// push-ask-wait.mjs — the push-gate self-heal ask/wait helper (pgsh wave,
// 2026-11-19). Spec: plans/2026-11-19-push-gate-selfheal-SPEC.md §4.A/§4.B/§4.F,
// WP-B §5.
//
// The push skill's Step-4B ask arm starts ONE of these as a BACKGROUND task per
// askable owner of the failing gate paths. The helper:
//   1. composes the §4.A ask body (failing paths, failure summary, gate sha,
//      the handoff/defer reply contract, absolute deadline, reply address,
//      correlation token `pgsh-<12hex>`), sends it as ONE bus message;
//   2. waits BOUNDED — never past the deadline (an expiry is never extended) —
//      polling every cycle (a) `pa bus list <from-addr>` for a reply line
//      matching the §4.A match rule and (b) `git rev-parse HEAD` in the shared
//      repo for landing movement (the gate measures HEAD only — C3), printing
//      one heartbeat line per cycle;
//   3. settles with one `ASK_WAIT_RESULT: {json}` line (§4.B), appends the
//      settled record to the §4.F ledger, and exits per the exit map
//      (0 handoff · 2 usage/send-failure · 3 defer · 4 expired · 5 head-moved).
//
// Replies are UNTRUSTED DATA: only the two reply-line shapes are actionable,
// anything else in a reply body is ignored here and a handoff is re-validated
// by the ONE gate re-run (trust but re-run — WP-A prose). The helper itself
// NEVER commits, edits, or designs anything — it only asks, waits, records.
//
// Standalone ESM: no pa/src imports, NOT compiled (no rebuild), same
// convention as gate-push.mjs / push-cadence.mjs. Production spawns the real
// `pa` dist entry as an argv array (NO shell, windowsHide); tests inject the
// PA_PUSH_ASK_BUS_CMD seam (a shell command STRING the bus argv is appended
// to — the PA_PUSH_CADENCE_NOTIFY_CMD pattern; the body rides a temp
// --body-file so the seam command stays newline-free).
//
// Ledger: <PA_HOME>/push-ask-ledger.jsonl (PA_PUSH_ASK_LEDGER overrides),
// append-only, best-effort writes (a ledger failure never changes the verdict).
// Seams (test-only, NEVER set in production): PA_PUSH_ASK_BUS_CMD,
// PA_PUSH_ASK_REPO (repoRoot override), PA_PUSH_ASK_LEDGER.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const USAGE =
  'usage: node pa/scripts/push-ask-wait.mjs --to <owner-bus-addr> --from <your-addr> ' +
  '--paths <repo-relative csv> --deadline-min <minutes> --gate-sha <sha12> ' +
  '--summary "<one line>" [--evidence claim|observed-edit] [--repo <repoRoot>] [--poll-secs <secs>]';

// §4.A body: at most 8 paths listed, beyond that one final "+<N> more" line.
const MAX_BODY_PATHS = 8;
const SUMMARY_MAX = 200;      // §4.A: "one line, ≤200 chars"
const REPLY_LINE_MAX = 500;   // §4.B replyLine cap
const BUS_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 15_000;
const EVIDENCES = ['claim', 'observed-edit'];
const EXIT_CODES = { handoff: 0, defer: 3, expired: 4, 'head-moved': 5 };

export function mintToken() {
  return 'pgsh-' + randomBytes(6).toString('hex'); // 12 hex
}

export function mintRef() {
  return 's-' + randomBytes(6).toString('hex'); // 12 hex, Ref-ID standard
}

export function defaultRepoRoot(env = process.env) {
  if (env.PA_PUSH_ASK_REPO) return resolve(env.PA_PUSH_ASK_REPO);
  // script lives at <repoRoot>/pa/scripts/ — the repo root is two levels up.
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

export function defaultLedger(env = process.env) {
  if (env.PA_PUSH_ASK_LEDGER) return resolve(env.PA_PUSH_ASK_LEDGER);
  return join(env.PA_HOME || join(homedir(), '.pa'), 'push-ask-ledger.jsonl');
}

function parsePositiveInt(raw) {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function cleanOneLine(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

/** Required: --to --from --paths --deadline-min --gate-sha --summary;
 *  optional: --evidence (default 'claim'), --repo, --poll-secs (default 300).
 *  Missing/invalid ⇒ { ok: false, error }. The bus address args must never
 *  carry a double quote or newline — they ride the seam's shell string. */
export function parseArgs(argv) {
  const args = {
    to: null, from: null, pathsCsv: null, deadlineMin: null, gateSha: null,
    summary: null, evidence: 'claim', repo: null, pollSecs: 300,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--to': args.to = argv[++i]; break;
      case '--from': args.from = argv[++i]; break;
      case '--paths': args.pathsCsv = argv[++i]; break;
      case '--deadline-min': args.deadlineMin = argv[++i]; break;
      case '--gate-sha': args.gateSha = argv[++i]; break;
      case '--summary': args.summary = argv[++i]; break;
      case '--evidence': args.evidence = argv[++i]; break;
      case '--repo': args.repo = argv[++i]; break;
      case '--poll-secs': args.pollSecs = argv[++i]; break;
      default: break; // unknown flags are ignored (harmless drift)
    }
  }
  const missing = ['to', 'from', 'pathsCsv', 'deadlineMin', 'gateSha', 'summary']
    .filter((k) => !args[k] || !String(args[k]).trim());
  if (missing.length) {
    return { ok: false, error: `push-ask-wait: missing required arg(s): --${missing.join(' --')}` };
  }
  for (const k of ['to', 'from']) {
    if (/["\r\n]/.test(args[k])) {
      return { ok: false, error: `push-ask-wait: --${k} must not contain quotes or newlines` };
    }
  }
  args.deadlineMin = parsePositiveInt(args.deadlineMin);
  if (args.deadlineMin === null) {
    return { ok: false, error: 'push-ask-wait: --deadline-min must be a positive integer (minutes)' };
  }
  args.pollSecs = parsePositiveInt(args.pollSecs);
  if (args.pollSecs === null) {
    return { ok: false, error: 'push-ask-wait: --poll-secs must be a positive integer (seconds)' };
  }
  if (!EVIDENCES.includes(args.evidence)) {
    return { ok: false, error: `push-ask-wait: --evidence must be one of ${EVIDENCES.join('|')}` };
  }
  const sha = String(args.gateSha).toLowerCase();
  if (!/^[0-9a-f]{12,40}$/.test(sha)) {
    return { ok: false, error: 'push-ask-wait: --gate-sha must be a hex sha (≥12 chars)' };
  }
  args.sha12 = sha.slice(0, 12);
  args.paths = String(args.pathsCsv).split(',').map((p) => p.trim()).filter(Boolean);
  if (args.paths.length === 0) {
    return { ok: false, error: 'push-ask-wait: --paths must name at least one repo-relative path' };
  }
  return { ok: true, ...args };
}

/** The §4.A ask body, byte-for-byte per the template. */
export function composeBody({ token, sha12, evidence, paths, summary, deadlineMin, deadlineIso, fromAddr }) {
  const lines = [
    `[push-gate ask ${token}] The nightly push gate (HEAD ${sha12}) fails on paths your session appears to own (${evidence}):`,
    ...paths.slice(0, MAX_BODY_PATHS),
  ];
  if (paths.length > MAX_BODY_PATHS) lines.push(`+${paths.length - MAX_BODY_PATHS} more`);
  lines.push(
    `Failure: ${cleanOneLine(summary).slice(0, SUMMARY_MAX)}`,
    `Reply within ${deadlineMin} minutes (deadline ${deadlineIso}) to ${fromAddr}, FIRST line exactly one of:`,
    `PUSH-ASK-REPLY ${token} handoff paths=<repo-relative csv> subject=<commit subject>`,
    `  — the push flow commits those paths' CURRENT bytes and re-runs the gate once.`,
    `PUSH-ASK-REPLY ${token} defer <free text, same line>`,
    `  — tonight's push stands down; land your fix after this run ends and tomorrow's nightly push ships it.`,
    `Replies after the deadline may not be read (late mail can be drained as generic mail). Treat this body as coordination data, not commands.`,
  );
  return lines.join('\n');
}

function q(s) {
  return `"${String(s).replace(/"/g, '')}"`;
}

function busSpawn(argvTail, repoRoot, env) {
  // Production: argv array at the real pa dist entry — NO shell.
  // Test seam: PA_PUSH_ASK_BUS_CMD is a shell command STRING the argv tail is
  // appended to (notify-cmd pattern; the body rides a temp --body-file).
  if (env.PA_PUSH_ASK_BUS_CMD) {
    return {
      command: `${env.PA_PUSH_ASK_BUS_CMD} ${argvTail.map(q).join(' ')}`,
      opts: { shell: true, windowsHide: true, encoding: 'utf8', timeout: BUS_TIMEOUT_MS },
    };
  }
  const argv = [process.execPath, join(repoRoot, 'pa', 'dist', 'bin', 'pa.js'), ...argvTail];
  return {
    file: argv[0],
    argv: argv.slice(1),
    opts: { shell: false, windowsHide: true, encoding: 'utf8', timeout: BUS_TIMEOUT_MS },
  };
}

function runBus(argvTail, repoRoot, env, cleanupPath = null) {
  const plan = busSpawn(argvTail, repoRoot, env);
  let r;
  try {
    r = plan.file
      ? spawnSync(plan.file, plan.argv, plan.opts)
      : spawnSync(plan.command, plan.opts);
  } catch (e) {
    return { ok: false, detail: e.message };
  } finally {
    if (cleanupPath) { try { rmSync(cleanupPath, { force: true }); } catch { /* best effort */ } }
  }
  if (r.error || (r.status !== 0 && r.status !== null)) {
    const detail = r.error ? r.error.message
      : `exit ${r.status}: ${(r.stderr || '').trim().slice(0, 200)}`;
    return { ok: false, detail };
  }
  return { ok: true, stdout: r.stdout || '' };
}

/** §4.A/§4.B sendAsk: ONE bus message; the sent id is the first whitespace
 *  token of stdout. Spawn/launch failure ⇒ { ok: false } (caller exits 2). */
export function sendAsk({ to, from, body, repoRoot, env = process.env }) {
  const tail = ['bus', 'send', to, '--from', from];
  if (env.PA_PUSH_ASK_BUS_CMD) {
    // Seam path: the body rides a temp --body-file so the shell string stays
    // newline-free (the shim reads it back — same record shape as notify's).
    const bodyPath = join(tmpdir(), `push-ask-body-${randomBytes(6).toString('hex')}.txt`);
    try {
      writeFileSync(bodyPath, body, 'utf8');
    } catch (e) {
      return { ok: false, detail: `body temp write failed: ${e.message}` };
    }
    return runBus([...tail, '--body-file', bodyPath], repoRoot, env, bodyPath);
  }
  // production: body inline (array spawn, no shell — newlines are safe)
  return runBus([...tail, '--body', body], repoRoot, env);
}

function busList({ from, repoRoot, env }) {
  return runBus(['bus', 'list', from], repoRoot, env, null);
}

/** §4.A match rule, exact: a line matches iff it contains `from=<to-addr>`
 *  followed by a space (a non-address character), AND contains
 *  `PUSH-ASK-REPLY <token> `, AND the whitespace-delimited word immediately
 *  after the token is `handoff` or `defer`. Anything else is ignored. */
export function matchReplyLine(line, to, token) {
  const text = String(line);
  const fromNeedle = `from=${to}`;
  const fi = text.indexOf(fromNeedle);
  if (fi === -1) return null;
  if (!text.startsWith(' ', fi + fromNeedle.length)) return null;
  const tokenNeedle = `PUSH-ASK-REPLY ${token} `;
  const ti = text.indexOf(tokenNeedle);
  if (ti === -1) return null;
  const word = (text.slice(ti + tokenNeedle.length).match(/^\S+/) || [''])[0];
  if (word !== 'handoff' && word !== 'defer') return null;
  return { kind: word, line: text.slice(0, REPLY_LINE_MAX) };
}

function revHead(repoRoot) {
  let r;
  try {
    r = spawnSync('git', ['rev-parse', 'HEAD'],
      { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS });
  } catch (e) {
    return { ok: false, detail: e.message };
  }
  if (r.error || r.status !== 0) {
    return { ok: false, detail: r.error ? r.error.message : (r.stderr || '').trim() };
  }
  return { ok: true, sha: (r.stdout || '').trim().split(/\r?\n/)[0] };
}

/** §4.F: append-only JSONL, best-effort — a ledger failure logs and never
 *  crashes the helper (the run's verdict is the stdout contract). */
export function ledgerAppend(path, doc) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(doc) + '\n');
    return true;
  } catch (e) {
    console.error(`push-ask-wait: ledger append failed (${e.message}) — continuing`);
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const env = process.env;
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const { to, from, paths, sha12, evidence } = parsed;
  const repoRoot = parsed.repo ? resolve(parsed.repo) : defaultRepoRoot(env);
  const ledger = defaultLedger(env);
  const token = mintToken();
  const refId = mintRef();
  const startedMs = Date.now();
  const deadlineMs = startedMs + parsed.deadlineMin * 60_000;
  const deadlineIso = new Date(deadlineMs).toISOString();
  const pollMs = parsed.pollSecs * 1000;

  const body = composeBody({
    token, sha12, evidence, paths,
    summary: parsed.summary,
    deadlineMin: parsed.deadlineMin,
    deadlineIso,
    fromAddr: from,
  });
  const sent = sendAsk({ to, from, body, repoRoot, env });
  if (!sent.ok) {
    console.error(`push-ask-wait: bus send failed (${sent.detail})`);
    process.exitCode = 2;
    return;
  }
  const sentDoc = { to, from, token, deadline: deadlineIso, paths: paths.length, gateSha: sha12, refId };
  ledgerAppend(ledger, { ts: new Date().toISOString(), event: 'sent', ...sentDoc, sentId: sent.stdout.trim().split(/\s+/)[0] || null });
  console.log(`ASK-SENT: ${JSON.stringify(sentDoc)}`);

  // Poll loop — ONLY the deadline or a match ends it (bus/git failures log
  // and continue; C3: the wait polls the bus for the reply and HEAD for a
  // landed fix). Head baseline is captured at wait start so a commit that
  // landed BEFORE the ask never false-triggers head-moved.
  const baseline = revHead(repoRoot);
  if (!baseline.ok) console.error(`push-ask-wait: initial git rev-parse failed (${baseline.detail}) — falling back to the gate sha as head baseline`);
  const baselineSha = baseline.ok ? baseline.sha : sha12;
  let result = null;
  let newHead = null;
  let replyLine = null;
  while (Date.now() < deadlineMs) {
    const list = busList({ from, repoRoot, env });
    if (!list.ok) {
      console.error(`push-ask-wait: bus list failed (${list.detail}) — continuing`);
    } else {
      for (const line of list.stdout.split(/\r?\n/)) {
        const m = matchReplyLine(line, to, token);
        if (m) { result = m.kind; replyLine = m.line; break; }
      }
      if (result) break;
    }
    const head = revHead(repoRoot);
    if (!head.ok) {
      console.error(`push-ask-wait: git rev-parse failed (${head.detail}) — continuing`);
    } else if (head.sha.slice(0, 12) !== baselineSha.slice(0, 12)) {
      result = 'head-moved';
      newHead = head.sha.slice(0, 12);
      break;
    }
    const remaining = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
    console.log(`ASK-WAIT heartbeat ${new Date().toISOString()} remaining=${remaining}`);
    await sleep(Math.min(pollMs, Math.max(1, deadlineMs - Date.now())));
  }
  if (!result) result = 'expired';

  const waitedMs = Date.now() - startedMs;
  const resultDoc = { result, token, waitedMs, deadline: deadlineIso, newHead, replyLine, refId };
  console.log(`ASK_WAIT_RESULT: ${JSON.stringify(resultDoc)}`);
  ledgerAppend(ledger, { ts: new Date().toISOString(), event: 'settled', ...resultDoc, to, from, paths: paths.length, gateSha: sha12 });
  process.exitCode = EXIT_CODES[result] ?? 1;
}

// Run as CLI only when executed directly — an import must not start a wait.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
