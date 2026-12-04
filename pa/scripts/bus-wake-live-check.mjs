#!/usr/bin/env node
// Live check of the bus wake (NOT run in CI; spends a few haiku tokens).
//
// Starts a throwaway streaming `claude -p` session wired with the §3.9 hook
// entries (launcher path = this repo's pa-hook.sh), lets it go idle, then sends
// it a bus message from a second process. PASS when a new assistant turn starts
// within 30 s and the wake hook's notice (`[pa bus] 1 new message(s) for <addr>`)
// was recorded by the hook (the cursor's `notified` ring holds the message id). Prints PASS or "FAIL <reason>", exits 0 or 1, and
// deletes its temp dirs.
//
//   node pa/scripts/bus-wake-live-check.mjs        (PA_BIN overrides the `pa` command)
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const hooksDir = join(here, 'hooks');
const launcher = join(hooksDir, 'pa-hook.sh');
const PA_BIN = process.env.PA_BIN || 'pa';
const WAKE_WAIT_MS = 30_000;

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'pa-wake-live-')));
const paHome = join(tmpRoot, 'pa-home');
const repo = join(tmpRoot, 'wake-live-repo');
const settingsFile = join(tmpRoot, 'settings.json');
mkdirSync(join(paHome, 'bus'), { recursive: true });
mkdirSync(join(repo, '.git'), { recursive: true });
writeFileSync(join(paHome, 'bus', 'hooks-dir'), hooksDir.replace(/\\/g, '/') + '\n');

const cmd = (script, ev) => `sh "${launcher}" ${script} ${ev}`;
writeFileSync(settingsFile, JSON.stringify({
  hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: cmd('bus-session-start.py', 'SessionStart'), timeout: 10 }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: cmd('bus-inject-claude.py', 'UserPromptSubmit'), timeout: 10 }] }],
    PostToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash', hooks: [{ type: 'command', command: cmd('bus-inject-claude.py', 'PostToolUse'), timeout: 10 }] }],
    Stop: [{ hooks: [{ type: 'command', command: cmd('bus-inject-claude.py', 'Stop'), timeout: 20 }] }],
    FileChanged: [{ hooks: [{ type: 'command', command: cmd('bus-watch-claude.py', 'FileChanged'), asyncRewake: true, timeout: 30 }] }],
  },
}, null, 2));

const sessionId = randomUUID();
const slug = basename(repo).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const addr = `claude@${slug}#${parseInt(createHash('sha256').update(sessionId).digest('hex').slice(0, 8), 16)}`;

const env = {};
for (const [k, v] of Object.entries(process.env)) {
  if (k.startsWith('PA_') || k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE') continue;
  env[k] = v;
}
env.PA_HOME = paHome;

let child;
let out = '';
let finished = false;
const done = (ok, reason) => {
  if (finished) return;
  finished = true;
  try { child?.kill('SIGKILL'); } catch { /* already gone */ }
  rmSync(tmpRoot, { recursive: true, force: true });
  console.log(ok ? 'PASS' : `FAIL ${reason}`);
  process.exit(ok ? 0 : 1);
};

const notifiedId = () => {
  try {
    const f = join(paHome, 'queues', `${addr.replace(/:/g, '+')}.cursor.json`);
    const cur = JSON.parse(readFileSync(f, 'utf8'));
    return Array.isArray(cur.notified) && cur.notified.length ? String(cur.notified[0]) : '';
  } catch { return ''; }
};

const userMsg = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';

child = spawn('claude', [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--model', 'haiku', '--setting-sources', 'project', '--settings', settingsFile,
  '--no-session-persistence', '--session-id', sessionId,
], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
child.on('error', (e) => done(false, `cannot start claude: ${e.message}`));

let firstResultSeen = false;
let sent = false;
let sentAt = 0;
let resultsAfterSend = 0;
let buf = '';
child.stdout.on('data', (d) => {
  const chunk = d.toString();
  out += chunk;
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'result' && !firstResultSeen) {
      firstResultSeen = true;
      // Session is idle now: send the mail from a second process.
      setTimeout(() => {
        // On Windows `pa` is a .cmd shim, which spawnSync cannot run without a shell;
        // with a shell, args are re-parsed by cmd.exe, so the spaced body is quoted.
        const win = process.platform === 'win32';
        const r = spawnSync(PA_BIN, ['bus', 'send', addr, '--from', 'live-check@harness#1', '--body', win ? '"wake-live-check ping"' : 'wake-live-check ping'], { env, encoding: 'utf8', shell: win });
        if (r.status !== 0) return done(false, `pa bus send failed: ${(r.stderr || r.stdout || '').trim().slice(0, 200)}`);
        sent = true;
        sentAt = Date.now();
        setTimeout(() => {
          if (resultsAfterSend < 1) done(false, 'no assistant turn started within 30 s of the send');
        }, WAKE_WAIT_MS + 5000);
      }, 2000);
    } else if (sent && ev.type === 'result') {
      resultsAfterSend++;
      // Nothing else starts a turn on an idle session, so a turn after the send
      // proves the wake; the notice text is proven by the hook having recorded the
      // message id in the cursor's `notified` ring (it printed the notice, exited 2).
      // Claude Code does not echo rewake stderr verbatim into stream-json.
      if (notifiedId()) done(true);
      else {
        if (process.env.DEBUG_LIVE) console.error(out);
        done(false, 'a turn ran after the send but the wake hook recorded no notified id');
      }
    } else if (sent && ev.type === 'assistant' && Date.now() - sentAt > WAKE_WAIT_MS) {
      done(false, 'assistant turn started later than 30 s after the send');
    }
  }
});
child.stderr.on('data', () => { /* diagnostics are not part of the verdict */ });
child.on('exit', () => { if (!finished) done(false, 'claude exited before the check finished'); });

child.stdin.write(userMsg('Reply with the single word READY.'));
setTimeout(() => done(false, 'first turn did not finish within 120 s'), 120_000).unref();
