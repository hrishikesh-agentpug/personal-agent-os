// Follow-ups v2 UI preview (2026-11-15/16): the REAL router + REAL public/ shell
// over a seeded temp ledger with dummy data covering every follow-up state
// (fake brain/CLIs — nothing runs). Build pa + voice-inbox first, then
//   node docs/mockup-preview/app-preview-server.mjs
// It prints {port, token, tenant, ids}. Open http://127.0.0.1:<port>/, set
// localStorage vi.session_token / vi.tenant_id, go to #c=<id>; or run
// shoot-followups.mjs (Playwright) which does that and writes v231-*.png here.
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.PA_HOME = mkdtempSync(join(tmpdir(), 'vi-ui-preview-'));
process.env.PA_NOTIFY_DISABLED = '1';
process.env.VOICE_INBOX_JWT_SECRET = 'vi-ui-preview-secret';
const VI = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
const REPO = fileURLToPath(new URL('../../../..', import.meta.url)).replace(/[\\/]$/, '');
const imp = (p) => import(pathToFileURL(p).href);
const L = await imp(`${VI}/dist/ledger.js`);
const { createRouter } = await imp(`${VI}/dist/routes.js`);
const { createSession } = await imp(`${VI}/dist/identity.js`);
const { createFollowupEngine } = await imp(`${VI}/dist/followup-engine.js`);
const F = await imp(`${VI}/dist/followups.js`);
const { runLedgerScript } = await imp(`${VI}/dist/followup-wiring.js`);
const store = await imp(`${REPO}/pa/dist/src/lib/lane-engine/thread-store.js`);

const HOME = process.env.PA_HOME;
mkdirSync(join(HOME, 'voice-inbox'), { recursive: true });
const db = L.openLedger(join(HOME, 'voice-inbox', 'ledger.sqlite'));
const T = L.upsertTenant(db, { telegramUserId: 1, telegramChatId: 0, displayName: 'Op' }).tenant_id;
const { token } = createSession(db, T, 168);
const iso = (offMs) => new Date(Date.now() + offMs).toISOString();
const UNDO_MS = Number(process.env.PREVIEW_UNDO_MS ?? 9_000);

function running(text, steps, worker = 'claude') {
  const R = L.createTask(db, T, { source: 'text', requestText: text }).task_id;
  L.transitionTask(db, T, R, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
  L.transitionTask(db, T, R, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
  for (const s of steps) L.appendEvent(db, T, R, 'task.progress', { payload: { step: s } });
  db.prepare('UPDATE tasks SET worker_cli = ?, worker_dispatch_id = ?, worker_resource = ? WHERE task_id = ?').run(worker, `dsp-${R}`, 'pwa-0_5-th1', R);
  return R;
}
function fu(conv, text, patch, opts = {}) {
  const voice = opts.voice === true;
  const t = L.createTask(db, T, voice
    ? { source: 'voice', requestText: text, conversationId: conv, supersedeAtJoin: false, initialState: 'transcribing' }
    : { source: 'text', requestText: text, conversationId: conv, supersedeAtJoin: false }).task_id;
  if (voice && opts.transcribed !== false) L.transitionTask(db, T, t, 'received', { eventKind: 'task.transcribed' });
  F.createFollowup(db, { tenantId: T, taskId: t, conversationId: conv, requested: patch.requested ?? 'auto' });
  if (Object.keys(patch).length > 0) F.transitionFollowup(db, T, t, ['new'], patch);
  return t;
}
async function answeredAsk(conv, running, question, summary, short, answer) {
  const ask = fu(conv, question, { state: 'answering', kind: 'ask', decided_by: 'brain', reason: 'sounds like a question', target_task: running });
  await runLedgerScript(REPO, 'task_complete.py', ['--task', ask, '--glance', '--summary', summary, '--short', short, '--glance-for', running]);
  F.transitionFollowup(db, T, ask, ['answering'], { state: 'answered', answer_json: JSON.stringify(answer) });
  return ask;
}

// A — running work on Claude, with one of each "waiting" state.
const A = running('Migrate the billing tables to the new schema', [
  'Read the current billing schema.', 'Wrote the migration for invoices.', 'Running the test suite — 3 of 41 failing.',
]);
const askA = await answeredAsk(A, A, 'how far along is it?',
  'About two thirds done: the invoice migration is written and the test suite is running now.',
  'About two thirds done; tests are running.', { ack: false, source: 'From the live Claude session', by: 'model' });
const ackA = await answeredAsk(A, A, 'thanks!', 'Acknowledged.', 'Acknowledged.', { ack: true, source: 'From the live Claude session', by: 'model' });
const q1 = fu(A, "also update the README when you're done", { state: 'queued', kind: 'queue', decided_by: 'brain', rung: 'typesafe', reason: 'sounds like new work', target_key: '0_5', target_record: 't-1' });
const qv = fu(A, 'and send the summary to Priya afterwards', { state: 'queued', kind: 'queue', decided_by: 'operator', requested: 'queue', target_key: '0_5', target_record: 't-1' }, { voice: true });
const rw = fu(A, 'actually use Postgres, not MySQL', { state: 'redirect_waiting', kind: 'redirect', decided_by: 'brain', reason: 'sounds like a change', undo_until: iso(UNDO_MS), target_key: '0_5', target_record: 't-1', target_run_seq: 1, target_dispatch: `dsp-${A}` });
const reading = fu(A, 'keep the old columns for a week', { state: 'deciding', lease_until: iso(60_000) });

// B — a redirect that stopped Claude's run; Codex continues from Claude's session.
const B = running('Refactor the auth module', ['Mapped the session middleware.', 'Replaced the cookie store.']);
const rb = fu(B, 'use JWT instead of sessions', { state: 'picked_up', kind: 'redirect', decided_by: 'operator', requested: 'redirect', target_key: '0_5', target_record: 't-2', target_run_seq: 1, target_dispatch: `dsp-${B}`, continued_on: JSON.stringify({ from: 'claude', to: 'codex' }) });
L.transitionTask(db, T, rb, 'running', { eventKind: 'task.progress', eventPayload: { step: 'started' } });
L.appendEvent(db, T, rb, 'task.progress', { payload: { step: 'Switching the token issuer to JWT.' } });
db.prepare("UPDATE tasks SET worker_cli = 'codex' WHERE task_id = ?").run(rb);

// C — the worker waits on a typed question (the menu offers Answer).
const C = running('Set up the staging deploy', ['Read the deploy scripts.', 'Prepared the Terraform plan.']);
L.createInputRequest(db, T, C, { kind: 'text', prompt: 'Which AWS account should I deploy to — staging-eu or staging-us?', params: {} });

// D — the other statuses: being applied, sent as an answer, couldn't hear, couldn't deliver.
const D = running('Clean up the customer list', ['Found 1,204 duplicate rows.', 'Merging duplicates by email.']);
const dRedirecting = fu(D, 'keep the newest record when merging', { state: 'redirecting', kind: 'redirect', decided_by: 'operator', requested: 'redirect', target_key: '0_5', target_record: 't-4' });
const dAnswered = fu(D, 'yes, merge across both regions', { state: 'decided', kind: 'answer', decided_by: 'operator', requested: 'answer' });
L.transitionTask(db, T, dAnswered, 'cancelled', { eventKind: 'task.cancelled', eventPayload: { by: 'followup' } });
F.transitionFollowup(db, T, dAnswered, ['decided'], { state: 'answered_input', target_task: D });
const dUnheard = fu(D, '(voice message)', { state: 'failed', last_error: "couldn't hear that" }, { voice: true, transcribed: false });
L.transitionTask(db, T, dUnheard, 'transcribe_failed', { eventKind: 'task.failed', eventPayload: { reason: 'too short' } });
const dFailedAsk = fu(D, 'how many are left?', { state: 'failed', kind: 'ask', decided_by: 'brain', reason: 'sounds like a question', last_error: 'the answer could not be delivered' });

const engine = createFollowupEngine({
  db, store,
  signalInterrupt: () => {}, clearInterrupt: () => {}, isInFlight: () => false,
  stopWorker: async () => 0, pump: async () => {}, fire: async () => {},
  classify: async () => ({ kind: 'queue', by: 'fallback', reason: 'assistant unavailable' }),
  answer: async () => ({ ack: false, summary: 'It is still running the tests.', short: 'Still running the tests.', by: 'template', source: 'From the progress log' }),
  completeGlance: async () => true, answerInput: async () => true, releaseToPlacement: async () => true,
  repoRoot: REPO, workdirFor: (k) => join(HOME, 'topic-brains', k), undoMs: 10_000, log: () => {},
});
const handle = createRouter({
  db, config: { port: 0, inboxTopic: '0_1', sessionTtlHours: 168, pairingTtlMinutes: 10, conversationMode: 'serial' },
  repoRoot: REPO, followups: engine,
  pairingCodesPath: join(HOME, 'pc.json'), routeQueuePath: join(HOME, 'voice-inbox', 'route-queue.jsonl'),
  topicNamesPath: join(HOME, 'tn.json'), answersDir: join(HOME, 'answers'), filesDir: join(HOME, 'files'),
});
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/v1/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const out = await handle({ method: req.method, pathname: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.body ?? {}));
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const p = join(VI, 'public', rel);
  if (!existsSync(p)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[extname(p)] ?? 'application/octet-stream' });
  res.end(readFileSync(p));
});
server.listen(Number(process.env.PREVIEW_PORT ?? 0), '127.0.0.1', () => {
  const info = { port: server.address().port, token, tenant: T, A, B, C, D, q1, qv, rw, reading, askA, ackA, rb, dRedirecting, dAnswered, dUnheard, dFailedAsk };
  if (process.env.PREVIEW_INFO) writeFileSync(process.env.PREVIEW_INFO, JSON.stringify(info));
  console.log(JSON.stringify(info));
});
