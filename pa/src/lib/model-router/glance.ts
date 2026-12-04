/**
 * Glance pre-check layer (2026-10-31) — cheap external read of conversation state
 * to answer status questions without a full worker dispatch.
 *
 * Contract: brief 01-glance-core, design doc plans/2026-10-30-glance-precheck-design.md
 * + Addenda 1-6.
 */
import { askSystemOne, type TypeSafeRequest, type TypeSafeChoiceAnswer, isTypeSafeConfigured } from '../typesafe-client.js';
import { log } from '../log.js';
import { readLiveAsyncWork, type AsyncWorkRow } from '../observations.js';
import { paHome } from '../../paths.js';
import { openReadonly } from '../voice-inbox-transcribe.js';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { runGlanceWriterChain, type GlanceWriterDeps } from './glance-writer.js';
import { CLAUDE_FAMILY_WORKERS, claudeProjectDir } from '../session-discovery.js';
import { redactSecrets } from '../redact.js';
import { VOICE_INBOX_PLACEMENT_INFLIGHT_STATES } from '../voice-inbox-ledger.js';
import { VOICE_INBOX_LIVE_STATES } from '../voice-inbox-ledger.js';
import { tenantRoleCached } from '../voice-inbox-ledger.js';
import { isLaneRoutingKey, isMemberLaneStoreKey, laneStoreKeyFor } from '../lane-engine/lane-key.js';

export type GlanceVerdict = 'answer' | 'dispatch' | 'ack';

export interface GlanceInput {
  taskId: string;
  conversationId: string;
  requestText: string;
}

export interface GlanceOutcome {
  verdict: GlanceVerdict;
  answerSummary?: string;
  answerShort?: string;
  basis: string[];
  asOf: string;
  sideSessionPath?: string;
  /** The turn this answer describes (ST-2); WP-G1h passes it as --glance-for. */
  glanceFor?: string;
}

interface SideSession {
  qa: Array<{ q: string; a: string; at: string }>;
  openedAt: string;
}

/** Resolved per call (NOT at module load): tests point PA_HOME at a temp dir
 *  after import, and a load-time capture would read/write the real home. */
function glanceDir(): string {
  return join(paHome(), 'glance-sessions');
}
/** Bounded side-session: the newest 50 Q&A pairs survive; older pairs drop. */
const SIDE_SESSION_MAX_QA = 50;
/** Addendum 2 §5: an answer (or ack) verdict engages only at confidence ≥ 0.75;
 *  below that — any doubt — normal placement. */
const ANSWER_MIN_CONFIDENCE = 0.75;

const JUDGE_HINT_OPTIONS = ['interrupt', 'side-answer', 'ack'] as const;
type JudgeHint = (typeof JUDGE_HINT_OPTIONS)[number];

/** Read the newest N assistant messages from the owning worker's transcript.
 *  wp2 (Gap 3; Addendum 4 §1 / Addendum 5): read FROM THE BACK only,
 *  newest 2-3 assistant-visible progress lines. Missing/unreadable = absent.
 *  Currently supports claude-family (JSONL); others fail open (return empty). */
async function readWorkerTranscriptTail(
  ledgerPath: string,
  conversationId: string,
  tenantId: string,
  liveTaskIds: string[]
): Promise<string[] | undefined> {
  if (liveTaskIds.length === 0) return undefined;

  // Find the newest live task with a worker_cli that we can read
  const db = openReadonly(ledgerPath);
  let workerCli: string | null = null;
  let taskCwd: string | null = null;
  let fallbackTaskCwd: string | null = null;
  try {
    const placeholders = liveTaskIds.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT task_id, tenant_id, worker_cli, worker_resource, routed_to FROM tasks
       WHERE task_id IN (${placeholders}) AND worker_cli IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`
    ).all(...liveTaskIds) as Array<{ task_id: string; tenant_id: string; worker_cli: string; worker_resource: string | null; routed_to: string | null }>;
    if (rows.length === 0) return undefined;
    workerCli = rows[0].worker_cli;

    // Resolve working directory from topic routing key (or extract from worker_resource)
    let topicKey = rows[0].routed_to;
    if (!topicKey && rows[0].worker_resource) {
      const m = /^topic-(.+?)(?:-th\d+)?$/.exec(rows[0].worker_resource);
      if (m) topicKey = m[1];
    }
    if (topicKey) {
      // member-tenant leak fence (WP-3, 2026-11-18, spec §6 WP-3.2): a member
      // tenant's glance reads HER lane brain — the routing key derives the
      // suffixed store key (`0_0.t-<tenant>`); operator tenants keep the bare
      // key byte-identically. Role resolves through the ONE pa-side seam
      // (voice-inbox-ledger.tenantRoleCached), fail-closed to member.
      // The suffix derivation applies ONLY to lane-shaped routing keys
      // (`<chat>_<thread>`): a key derived from the legacy `topic-` resource
      // regex is a telegram-era operator-only surface a member ask can never
      // route to, and suffixing it would (a) derive a garbage
      // `mytopic.t-<id>` dir and (b) run the role read against legacy
      // role-less ledger schemas, failing THEM closed into that garbage dir
      // (the glance-precheck wp2 fixture). Lane keys are the only
      // member-reachable shape — the fence loses nothing.
      const roleTenant = rows[0].tenant_id || tenantId;
      const storeKey = isLaneRoutingKey(topicKey)
        ? laneStoreKeyFor(topicKey, roleTenant, tenantRoleCached(db, roleTenant) === 'operator')
        : topicKey;
      const topicHome = join(paHome(), 'topic-brains', storeKey);
      fallbackTaskCwd = topicHome;
      let projectDir: string | null = null;
      // Leak-fence code recheck (2026-11-23): a MEMBER glance never follows
      // the brain's `## Project pointers` — the pointed-at project dir's
      // newest claude session is an operator terminal transcript, and its
      // tail would land in her glance answer. She reads her own dir only.
      const memberGlance = isMemberLaneStoreKey(storeKey);
      try {
        const { existsSync: fsExistsSync, readFileSync: fsReadFileSync } = await import('fs');
        const brainPath = join(topicHome, 'BRAIN.md');
        if (!memberGlance && fsExistsSync(brainPath)) {
          const brainMd = fsReadFileSync(brainPath, 'utf8');
          const m = /## Project pointers\n([\s\S]+?)(?=\n##|\nOther topics:|\nCentral brain:|$)/i.exec(brainMd);
          if (m) {
            const ptrMatch = m[1].match(/^\s*-\s+((?:[A-Za-z]:)?\/.*\/CLAUDE\.md)$/m);
            if (ptrMatch) {
              const lastSlash = ptrMatch[1].lastIndexOf('/');
              projectDir = ptrMatch[1].substring(0, lastSlash);
            }
          }
        }
      } catch { /* fail open */ }
      taskCwd = projectDir ?? topicHome;
    } else {
      taskCwd = process.cwd();
    }
  } finally {
    db.close();
  }

  if (!workerCli || !CLAUDE_FAMILY_WORKERS.has(workerCli)) {
    // Only claude-family transcripts are readable JSONL; others fail open
    return undefined;
  }

  try {
    const { homedir } = await import('os');
    const { readdirSync, statSync, readFileSync, existsSync } = await import('fs');

    const home = process.env.TEST_SESSION_HOME ?? homedir();
    const projectDir = claudeProjectDir(taskCwd, home);

    // Find the most recent session file (by mtime)
    let sessionFiles: string[] = [];
    try {
      if (existsSync(projectDir)) {
        sessionFiles = readdirSync(projectDir)
          .filter(f => f.endsWith('.jsonl'))
          .map(f => join(projectDir, f))
          .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
      }
    } catch {
      return undefined;
    }

    // Fallback to topic home directory if project dir had no session files
    if (sessionFiles.length === 0 && fallbackTaskCwd && fallbackTaskCwd !== taskCwd) {
      try {
        const fallbackProjectDir = claudeProjectDir(fallbackTaskCwd, home);
        if (existsSync(fallbackProjectDir)) {
          sessionFiles = readdirSync(fallbackProjectDir)
            .filter(f => f.endsWith('.jsonl'))
            .map(f => join(fallbackProjectDir, f))
            .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
        }
      } catch { /* fail open */ }
    }

    if (sessionFiles.length === 0) return undefined;

    // Read the tail of the most recent session file (last ~50 lines), newest lines first
    const transcriptTail: string[] = [];
    const MAX_LINES = 50;
    for (const file of sessionFiles) {
      try {
        const content = readFileSync(file, 'utf8');
        const lines = content.trim().split('\n').slice(-MAX_LINES);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];
          if (!line.trim()) continue;
          let entry: unknown;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          // Extract assistant messages (type: 'assistant')
          if (typeof entry === 'object' && entry !== null) {
            const e = entry as { type?: unknown; message?: { content?: unknown } };
            if (e.type === 'assistant') {
              const content = e.message?.content;
              let text: string | undefined;
              if (typeof content === 'string') {
                text = content;
              } else if (Array.isArray(content)) {
                for (const part of content) {
                  if (typeof part === 'object' && part !== null) {
                    const p = part as { type?: unknown; text?: unknown };
                    if (p.type === 'text' && typeof p.text === 'string') {
                      text = p.text;
                      break;
                    }
                  }
                }
              }
              if (text && text.trim().length > 0) {
                transcriptTail.push(text.trim());
                if (transcriptTail.length >= 3) break; // newest 2-3 assistant lines
              }
            }
          }
        }
        if (transcriptTail.length >= 3) break;
      } catch {
        // Unreadable file = fail open
        continue;
      }
    }

    return transcriptTail.length > 0 ? transcriptTail.reverse() : undefined; // chronological order
  } catch {
    return undefined;
  }
}

function normalizeChaseText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim().replace(/\s+/g, ' ');
}

const STATUS_CHASE_PHRASES = [
  'status', 'status update', 'any update', 'any updates', 'update', 'updates',
  'progress', 'progress report', 'where are we', 'where are we on this',
  'what is happening', 'what\'s happening', 'whats happening', 'whats the status',
  'what\'s the status', 'is it stuck', 'is it still running', 'stuck',
  'still working', 'still running', 'still there', 'you there', 'hello',
  'how is it going', 'how\'s it going',
];
const STATUS_CHASE_NORMALIZED = new Set(STATUS_CHASE_PHRASES.map(normalizeChaseText));

/** Filler around a pinned chase phrase ("Where are we on this now?",
 *  "Where are we now on this, by the way?") — stripped only for this lookup;
 *  the phrase list itself never changes here (2026-11-10, G2). */
export const CHASE_FILLER_RE = /\b(?:by the way|right now|now|btw|then|again|currently|please|so|ok|okay|hey|just)\b/g;

/** Chase phrases exempt from filler stripping: only the exact phrase counts. */
export const CHASE_EXACT_ONLY: ReadonlySet<string> = new Set(['update', 'updates']);

function isStatusChaseText(text: string | null | undefined): boolean {
  if (!text) return false;
  const norm = normalizeChaseText(text);
  if (STATUS_CHASE_NORMALIZED.has(norm)) return true;
  const stripped = norm.replace(CHASE_FILLER_RE, ' ').replace(/\s+/g, ' ').trim();
  // Phrases in CHASE_EXACT_ONLY match ONLY exactly (checked above): with filler
  // stripped, "Please update" / "update now" are instructions, not chases.
  if (CHASE_EXACT_ONLY.has(stripped)) return false;
  return stripped !== '' && STATUS_CHASE_NORMALIZED.has(stripped);
}

function isFeedbackShapedText(text: string | null | undefined): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  if (!/\bfeedback\b/.test(lower)) return false;
  const systemWords = ['thread', 'conversation', 'worker', 'assistant', 'topic', 'prompt', 'routing'];
  return systemWords.some(w => new RegExp(`\\b${w}\\b`).test(lower));
}

/** Turns the system writes itself (follow-ups, resumes, background-finished
 *  notices). Some carry no origin stamp, so the prompt's own opening words are a
 *  backstop (2026-11-10, verifier MAJOR-1). Never a status question. */
const MACHINE_TEXT_RE = /^(?:(?:Automatic follow-up|Condition-gated resume)(?: \[cr-|:)|The background work you started has finished|Your earlier reply on this task was a holding note)/;
export function isMachineWrittenText(text: string | null | undefined): boolean {
  return !!text && MACHINE_TEXT_RE.test(text.trim());
}

/** True when the task's newest task.received event is stamped origin "system". */
function receivedOriginIsSystem(db: ReturnType<typeof openReadonly>, taskId: string): boolean {
  const ev = db.prepare(
    `SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.received' ORDER BY event_id DESC LIMIT 1`
  ).get(taskId) as { payload_json: string | null } | undefined;
  try {
    return (JSON.parse(ev?.payload_json ?? '') as { origin?: unknown }).origin === 'system';
  } catch {
    return false;
  }
}

async function ensureGlanceDir(): Promise<void> {
  await mkdir(glanceDir(), { recursive: true });
}

async function loadSideSession(
  conversationId: string,
  ledgerPath?: string,
  tenantId?: string
): Promise<SideSession | null> {
  const path = join(glanceDir(), `${conversationId}.json`);
  try {
    const raw = await readFile(path, 'utf8');
    const session = JSON.parse(raw) as SideSession;

    // wp3 (Gap 4; Addendum 3 §3): side-session dies with the main task.
    // Stale when: conversation has no non-terminal task AND newest Q&A pair
    // is older than the last task's completion.
    if (ledgerPath && tenantId && session.qa.length > 0) {
      const db = openReadonly(ledgerPath);
      try {
        // Check for any non-terminal task in the conversation
        const liveRow = db.prepare(
          `SELECT 1 FROM tasks
           WHERE tenant_id = ? AND conversation_id = ?
           AND state IN (${[...VOICE_INBOX_LIVE_STATES].map((s) => `'${s}'`).join(', ')})
           LIMIT 1`
        ).get(tenantId, conversationId);
        if (!liveRow) {
          // No live tasks - check if newest Q&A is older than last completion
          const lastQa = session.qa[session.qa.length - 1];
          const lastQaAt = Date.parse(lastQa.at);
          if (!Number.isNaN(lastQaAt)) {
            const completedRow = db.prepare(
              `SELECT MAX(ts) as last_completed FROM events
               WHERE tenant_id = ? AND kind = 'task.completed'
               AND task_id IN (SELECT task_id FROM tasks WHERE conversation_id = ? AND tenant_id = ?)`
            ).get(tenantId, conversationId, tenantId) as { last_completed: string | null } | undefined;
            if (completedRow?.last_completed) {
              const lastCompletedAt = Date.parse(completedRow.last_completed);
              if (!Number.isNaN(lastCompletedAt) && lastQaAt < lastCompletedAt) {
                // Newest Q&A is older than the last task completion - session is stale
                return null;
              }
            }
          }
        }
      } finally {
        db.close();
      }
    }

    return session;
  } catch {
    return null;
  }
}

async function saveSideSession(conversationId: string, session: SideSession): Promise<void> {
  await ensureGlanceDir();
  const path = join(glanceDir(), `${conversationId}.json`);
  await writeFile(path, JSON.stringify(session, null, 2), 'utf8');
}

async function appendSideSessionQA(
  conversationId: string,
  q: string,
  a: string,
  ledgerPath?: string,
  tenantId?: string
): Promise<void> {
  const session = await loadSideSession(conversationId, ledgerPath, tenantId) ?? { qa: [], openedAt: new Date().toISOString() };
  session.qa.push({ q, a, at: new Date().toISOString() });
  if (session.qa.length > SIDE_SESSION_MAX_QA) {
    session.qa = session.qa.slice(-SIDE_SESSION_MAX_QA);
  }
  await saveSideSession(conversationId, session);
}

interface EvidenceBundle {
  tasks: Array<{
    taskId: string;
    state: string;
    requestText: string | null;
    lastProgress: string[];
    pendingInput: string | null;
    resultSummary: string | null;
    /** The task's IN SHORT line (a complete sentence); null on ledgers that predate the column. */
    resultShort: string | null;
    workerCli: string | null;
    /** Operator-facing phase of the turn (ST-5). */
    phase: 'running' | 'asking' | 'queued' | 'transcribing' | 'finished' | 'failed' | 'active';
    createdAt: string;
    /** A turn the system wrote itself — listed as "An automatic follow-up", never by its prompt. */
    machine: boolean;
  }>;
  asyncWork: AsyncWorkRow[];
  /** The conversation's live (routed/running/awaiting_input) task ids at
   *  bundle time — the race rule re-reads THESE immediately before answering
   *  (design § Races: if the target went terminal while Glance composed, the
   *  real completion card is the answer, not ours). */
  liveTaskIds: string[];
  asOf: string;
  /** Worker transcript tail (wp2, Gap 3; Addendum 4 §1 / Addendum 5).
   *  Newest 2-3 assistant-visible progress lines from the owning worker's
   *  session transcript, read from the back. Absent when unreadable. */
  transcriptTail?: string[];
  /** Newest finished turns of the conversation (excluding glance-answered,
   * machine-written and status-ping turns), newest last — context so the
   * judge can tell a NEW same-topic question from a question about the
   * running work (operator 2026-11-17, vi-f22b39ce3cf1). */
  recentFinished: Array<{ requestText: string | null; answerShort: string | null; createdAt: string }>;
}

async function gatherEvidenceBundle(
  ledgerPath: string,
  conversationId: string,
  tenantId: string,
  excludeTaskId: string
): Promise<EvidenceBundle> {
  const db = openReadonly(ledgerPath);
  const asOf = new Date().toISOString();

  try {
    // result_short is the already-complete IN SHORT sentence; older/test
    // ledgers may lack the column, so select it only when it exists.
    const taskCols = (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map(c => c.name);
    const hasShort = taskCols.includes('result_short');
    const hasRetried = taskCols.includes('retried_by');
    const eventsHasPayload = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>)
      .some(c => c.name === 'payload_json');
    const taskRows = db.prepare(
      `SELECT task_id, state, request_text, result_summary, ${hasShort ? 'result_short' : 'NULL AS result_short'}, worker_cli, created_at, ${hasRetried ? 'retried_by' : 'NULL AS retried_by'}
       FROM tasks
       WHERE tenant_id = ? AND conversation_id = ? AND task_id != ?
       ORDER BY created_at ASC`
    ).all(tenantId, conversationId, excludeTaskId) as Array<{
      task_id: string;
      state: string;
      request_text: string | null;
      result_summary: string | null;
      result_short: string | null;
      worker_cli: string | null;
      created_at: string;
      retried_by: string | null;
    }>;

    // Prior Glance answers complete as 'done' turns but are not work (G3).
    const glanceIds = new Set<string>();
    if (eventsHasPayload) {
      const gRows = db.prepare(
        `SELECT task_id, payload_json FROM events
         WHERE tenant_id = ? AND kind = 'task.completed' AND payload_json LIKE '%"glance"%'
         AND task_id IN (SELECT task_id FROM tasks WHERE tenant_id = ? AND conversation_id = ?)`
      ).all(tenantId, tenantId, conversationId) as Array<{ task_id: string; payload_json: string | null }>;
      for (const g of gRows) {
        try {
          if ((JSON.parse(g.payload_json ?? '') as { glance?: unknown }).glance === true) glanceIds.add(g.task_id);
        } catch { /* a parse error skips the row */ }
      }
    }

    const inflight: ReadonlySet<string> = VOICE_INBOX_PLACEMENT_INFLIGHT_STATES;
    // States the bundle knows are not live work. Anything else the ledger grows
    // later is treated as in progress, never as "did not finish".
    const NOT_LIVE_STATES = new Set(['done', 'failed', 'transcribe_failed', 'cancelled', 'result_ready']);
    // An earlier status-check ping, or a Glance-answered turn, is not work.
    const isPing = (r: (typeof taskRows)[number]): boolean =>
      glanceIds.has(r.task_id) || isStatusChaseText(r.request_text);
    const live = taskRows.filter(r => (inflight.has(r.state) || !NOT_LIVE_STATES.has(r.state)) && !isPing(r));
    let newestFinished: (typeof taskRows)[number] | undefined;
    const isMachine = (r: (typeof taskRows)[number]): boolean =>
      isMachineWrittenText(r.request_text) || (eventsHasPayload && receivedOriginIsSystem(db, r.task_id));
    for (const r of taskRows) {
      if (isPing(r) || isMachine(r)) continue;
      const eligible = (r.state === 'done' && !glanceIds.has(r.task_id))
        || ((r.state === 'failed' || r.state === 'transcribe_failed') && r.retried_by == null);
      if (!eligible) continue;
      if (!newestFinished
        || r.created_at > newestFinished.created_at
        || (r.created_at === newestFinished.created_at && r.task_id > newestFinished.task_id)) {
        newestFinished = r;
      }
    }
    const recentFinishedRows = taskRows
      .filter(r => r.state === 'done' && !glanceIds.has(r.task_id) && !isPing(r) && !isMachine(r))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      .slice(0, 5)
      .reverse();
    const scoped = taskRows.filter(r => live.includes(r) || r === newestFinished);

    const phaseOf = (state: string): EvidenceBundle['tasks'][number]['phase'] => {
      switch (state) {
        case 'running': return 'running';
        case 'awaiting_input': return 'asking';
        case 'received':
        case 'routed': return 'queued';
        case 'transcribing': return 'transcribing';
        case 'done': return 'finished';
        case 'failed':
        case 'transcribe_failed': return 'failed';
        default: return 'active';
      }
    };

    // Progress text comes from where the producers write it (C11): a step lives
    // in payload_json.step (summary NULL); rows that carry a summary are
    // steer/batch markers and never become the progress sentence.
    const progressFor = (taskId: string): string[] => {
      if (!eventsHasPayload) {
        const rows = db.prepare(
          `SELECT summary FROM events
           WHERE task_id = ? AND kind = 'task.progress'
           ORDER BY ts DESC LIMIT 3`
        ).all(taskId) as Array<{ summary: string }>;
        return rows.map(r => r.summary).reverse();
      }
      const rows = db.prepare(
        `SELECT summary, payload_json FROM events
         WHERE task_id = ? AND kind = 'task.progress'
         ORDER BY event_id DESC LIMIT 20`
      ).all(taskId) as Array<{ summary: string | null; payload_json: string | null }>;
      const texts: string[] = [];
      for (const r of rows) {
        let payload: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(r.payload_json ?? '');
          if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
        } catch { /* no payload */ }
        if (typeof payload.steer_outcome === 'string'
          || payload.landed === true
          || typeof payload.turn_group === 'string'
          || 'scheduled_callback' in payload
          || 'scheduled_resolved' in payload
          || 'live_input' in payload) continue;
        let text = '';
        if (typeof payload.step === 'string' && payload.step !== '' && payload.step !== 'started') text = payload.step;
        else if (typeof r.summary === 'string' && r.summary !== '') text = r.summary;
        if (!text) continue;
        texts.push(text);
        if (texts.length >= 3) break;
      }
      return texts.reverse();
    };

    const tasks: EvidenceBundle['tasks'] = [];
    const liveTaskIds: string[] = live.map(r => r.task_id);
    for (const row of scoped) {
      const inputRow = db.prepare(
        `SELECT prompt FROM input_requests
         WHERE task_id = ? AND tenant_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`
      ).get(row.task_id, tenantId) as { prompt: string } | undefined;

      tasks.push({
        taskId: row.task_id,
        state: row.state,
        requestText: row.request_text,
        lastProgress: progressFor(row.task_id),
        pendingInput: inputRow?.prompt ?? null,
        resultSummary: row.result_summary,
        resultShort: row.result_short,
        workerCli: row.worker_cli,
        phase: phaseOf(row.state),
        createdAt: row.created_at,
        machine: isMachineWrittenText(row.request_text) || (eventsHasPayload && receivedOriginIsSystem(db, row.task_id)),
      });
    }

    const asyncWork = await readLiveAsyncWork();
    const relevantAsyncWork = asyncWork.filter(aw => aw.taskId && taskRows.some(t => t.task_id === aw.taskId));

    // v1 evidence is ledger-only (Addendum 2 §2): lane.status reads and the
    // worker-transcript tail are v2; the ledger already carries lane
    // milestones as task.progress lines on the lane's task.

    // wp2: read worker transcript tail from the owning live task's worker_cli
    const transcriptTail = await readWorkerTranscriptTail(ledgerPath, conversationId, tenantId, liveTaskIds);

    return { tasks, asyncWork: relevantAsyncWork, liveTaskIds, asOf, transcriptTail,
      recentFinished: recentFinishedRows.map(r => ({
        requestText: r.request_text ? truncateWords(r.request_text, 80) : null,
        answerShort: r.result_short ?? (r.result_summary ? firstSentence(r.result_summary, 100) : null),
        createdAt: r.created_at,
      })),
    };
  } finally {
    db.close();
  }
}

const MACHINE_TURN_LABEL = 'An automatic follow-up';
/** A turn's request as shown to a reader or a model; a machine-written turn's prompt is never printed. */
function shownRequest(task: EvidenceBundle['tasks'][number]): string | null {
  return task.machine ? MACHINE_TURN_LABEL : task.requestText;
}

function buildJudgePrompt(bundle: EvidenceBundle, requestText: string): string {
  const lines = [
    'You are the interrupt gate for a running conversation. The operator asks a quick question.',
    'Decide: does the message ask for work/change/fix/live verification, or does the state show a real failure needing the real thread?',
    'Options: interrupt | side-answer | ack',
    '',
    '=== EVIDENCE BUNDLE ===',
    `As of: ${bundle.asOf}`,
    '',
    'Open/Recent Tasks:',
  ];
  for (const task of bundle.tasks) {
    lines.push(`  ${task.taskId} [${task.state}]`);
    const shownReq = shownRequest(task);
    if (shownReq) lines.push(`    Request: ${truncateWords(shownReq, 200)}`);
    if (task.lastProgress.length) {
      lines.push(`    Last progress: ${task.lastProgress.slice(-3).join('; ')}`);
    }
    if (task.pendingInput) lines.push(`    Waiting for input: ${truncateWords(task.pendingInput, 150)}`);
    if (task.resultSummary) lines.push(`    Result: ${truncateWords(task.resultSummary, 150)}`);
  }
  if (bundle.recentFinished.length) {
    lines.push('', 'Recent conversation turns (newest last; context about what was already asked and answered - NOT the running work):');
    for (const rt of bundle.recentFinished) {
      lines.push(`  Asked: ${rt.requestText ?? '(no request)'}`);
      if (rt.answerShort) lines.push(`  Answered: ${truncateWords(rt.answerShort, 100)}`);
    }
  }
  if (bundle.asyncWork.length) {
    lines.push('', 'Async Work Registry:');
    for (const aw of bundle.asyncWork) {
      lines.push(`  ${aw.laneId} [${aw.state}]${aw.brief ? ` - ${aw.brief}` : ''} (live: ${aw.live})`);
      if (aw.state === 'running' && aw.lastTransitionAt) {
        const silentMs = Date.now() - Date.parse(aw.lastTransitionAt);
        if (silentMs > 15 * 60 * 1000) {
          lines.push(`    STALLED: silent ${Math.round(silentMs / 60000)} min while claiming running`);
        }
      }
    }
  }
  lines.push('', `=== OPERATOR MESSAGE ===`, requestText, '');
  lines.push('Respond with exactly one choice: interrupt | side-answer | ack');
  return lines.join('\n');
}

async function runJudgeGate(bundle: EvidenceBundle, requestText: string): Promise<GlanceVerdict> {
  if (!isTypeSafeConfigured()) {
    return 'dispatch';
  }

  const prompt = buildJudgePrompt(bundle, requestText);
  const request: TypeSafeRequest = {
    state: { as_of: bundle.asOf },
    questions: {
      gate: {
        type: 'choice',
        instructions: String(redactSecrets(prompt)),
        criteria: {
          interrupt: {
            what: 'Message asks for work, a change, a fix, or live verification of the outside world (bank/site/mail), OR asks a NEW question of its own (credentials, how-to, a fresh fact, a recommendation) that is not about the progress of the running work, OR the evidence shows a real failure (blocked/failed/escalated/STALLED >15min) that needs the real thread to investigate, OR the message reports that earlier turns or answers were missed, steered wrongly, or mishandled, OR the message is a question of its own phrased as a confirmation ("..., right?", "..., correct?", "is that still the case?") even when it shares the running work\'s topic',
            not_for: 'Pure status questions (progress, stuck, done, waiting) and acknowledgments',
          },
          'side-answer': {
            what: 'A question ABOUT THE RUNNING WORK itself whose answer is in the evidence bundle (progress recap, waiting-for-input since time, detected failure with what/when, nothing needed from operator)',
            not_for: 'Any new question of its own (credentials, how-to, facts), or a request needing new observation, work, or a nuanced written answer; also any question whose answer needs facts NOT literally present in the evidence bundle: new factual/how-to/config questions, or "also / what about" follow-ups that add a new sub-question; also a same-TOPIC question that asks its own fact or confirmation - sharing the running work\'s topic (same project, same document) is not being about the running work',
          },
          ack: {
            what: 'Pure acknowledgment (ok, thanks, got it) with no question',
            not_for: 'Any question or request',
          },
        },
      },
    },
  };

  const result = await askSystemOne(request, {
    purpose: 'glance-gate',
    timeoutMs: 4000,
    lenient: true,
  });

  if (!result.ok) {
    return 'dispatch';
  }

  const answer = result.answers.gate as TypeSafeChoiceAnswer | undefined;
  if (!answer || answer.type !== 'choice') return 'dispatch';

  const choice = answer.choice as JudgeHint;
  if (choice === 'interrupt') return 'dispatch';
  // Addendum 2 §5: below the confidence floor — any doubt — dispatch. A
  // low-confidence ack is the dangerous direction: it would complete a real
  // message with "Acknowledged."
  if ((answer.confidence ?? 0) < ANSWER_MIN_CONFIDENCE) return 'dispatch';
  if (choice === 'ack') return 'ack';
  return 'answer';
}

/** Hard shape bounds for every Glance answer (operator 2026-11-08): it renders
 *  as a working-section line, so it stays SHORT - at most 3 lines, ~60 words -
 *  and each line is a whole sentence, never a mid-sentence cut. */
export const GLANCE_MAX_LINES = 3;
export const GLANCE_MAX_WORDS = 60;
// = task_complete.py FLAT_PROSE_MAX_CHARS (pinned by glance-precheck.test.ts)
export const GLANCE_FLAT_PROSE_MAX = 300;

function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

/** Split plain text into whole sentences (newlines are hard boundaries; a
 *  period inside "1.16.0" or "e.g." does not split - the next char must be
 *  whitespace then an uppercase letter, digit, quote or bracket). */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n+/)) {
    const p = para.replace(/\s+/g, ' ').trim();
    if (!p) continue;
    for (const piece of p.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/)) {
      const t = piece.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

/** The first whole sentence of `text`, or a word-boundary cut with an
 *  ellipsis when that sentence alone exceeds `max` characters. */
export function firstSentence(text: string, max: number): string {
  const sentences = splitSentences(toPlainGlanceText(text));
  const first = sentences[0] ?? '';
  return first.length <= max ? first : truncateWords(first, max);
}

/** A task's one-sentence outcome: its IN SHORT line when present, else the
 *  first sentence-bearing paragraph of the summary (never the heading). */
function outcomeSentence(task: EvidenceBundle['tasks'][number], max: number): string {
  if (task.resultShort && task.resultShort.trim()) return firstSentence(task.resultShort, max);
  if (!task.resultSummary) return '';
  const paras = toPlainGlanceText(task.resultSummary).split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const body = paras.find(p => /[.!?]/.test(p)) ?? paras[0] ?? '';
  return firstSentence(body, max);
}

/** Final shaping for every Glance answer, whatever wrote it (family writer,
 *  Groq, template): plain text, whole sentences only, at most
 *  GLANCE_MAX_LINES lines / GLANCE_MAX_WORDS words, one sentence per
 *  paragraph (blank line between). Idempotent. */
export function shapeGlanceAnswer(text: string): string {
  const sentences = splitSentences(toPlainGlanceText(text));
  const kept: string[] = [];
  let words = 0;
  for (const s of sentences) {
    if (kept.length >= GLANCE_MAX_LINES) break;
    const w = wordCount(s);
    if (kept.length === 0) {
      // The first sentence always survives; clip it only if it alone is over budget.
      if (w > GLANCE_MAX_WORDS) {
        const clipped = s.split(/\s+/).slice(0, GLANCE_MAX_WORDS).join(' ');
        kept.push(clipped + '…');
        words = GLANCE_MAX_WORDS;
      } else {
        kept.push(s);
        words = w;
      }
      continue;
    }
    if (words + w > GLANCE_MAX_WORDS) break;
    kept.push(s);
    words += w;
  }
  const out = kept.join('\n\n');
  // task_complete.py flat_prose_refusal refuses one unbroken paragraph over
  // FLAT_PROSE_MAX_CHARS and the answer is thrown away (G6) — cut it to fit.
  return !out.includes('\n\n') && out.length > GLANCE_FLAT_PROSE_MAX
    ? truncateWords(out, GLANCE_FLAT_PROSE_MAX - 1)
    : out;
}

/** One-line card text from a shaped answer: whole sentences, joined by a
 *  space, cut at a sentence boundary when over `max` characters. */
function shortFromShaped(shaped: string, max: number): string {
  const out: string[] = [];
  let len = 0;
  for (const s of splitSentences(shaped)) {
    const add = (out.length ? 1 : 0) + s.length;
    if (out.length && len + add > max) break;
    out.push(s);
    len += add;
  }
  const joined = out.join(' ');
  return joined.length <= max ? joined : truncateWords(joined, max);
}

const SECRET_ASK_RE = /\b(password|passcode|passphrase|username|user name|login|log in|credentials?|api key|token|secret|otp|pin code|ssh key)\b/i;
const NEW_ASK_RE = /\bhow (do|can|could|should|would|to)\b|\b(explain|tell me (about|how|why)|show me|give me|write|draft|find|look up|search|summari[sz]e|compare|recommend)\b/i;
const WH_START_RE = /^(also|and|so|ok|okay|btw)?[\s,]*(what|which|where|who|whose|when)\b/i;
const STATUS_WORD_RE = /\b(status|progress|running|stuck|stalled|done|finished|complete[d]?|working|taking|long|eta|update|waiting|still|yet|happening|going|doing|left|remaining|ready|failed|error)\b/i;
const GLANCE_MAX_ASK_CHARS = 240;

/** A short, self-contained status question ("Where are things with the export?",
 *  "How far along is it?") is a status question even without a status word — it
 *  goes to the judge, not straight to a helper (2026-11-10, G2). The shape must
 *  be the WHOLE utterance (filler stripped, <= 8 words, an optional "on/with/…
 *  <topic>" tail): "Where is it cheapest to buy a ticket?" is a new question. */
const STATUS_SHAPE_CORE = "(?:where are (?:we|things)|where is (?:it|this|that)|how far(?: along)?(?: (?:is|are) (?:it|this|that|things|we))?|how (?:is|are) (?:it|this|that|things) going|(?:is|are) (?:it|this|that) (?:done|finished|ready|over)|are (?:we|you) done|what'?s happening|what is happening|what'?s the status|what is the status)";
const STATUS_SHAPE_WHOLE_RE = new RegExp(`^${STATUS_SHAPE_CORE}(?: (?:on|with|for|about|in|of) [a-z0-9' ]+)?$`);
const STATUS_SHAPE_MAX_WORDS = 8;
export function isStatusShapeQuestion(text: string): boolean {
  const t = text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[^a-z0-9'\s]/g, ' ')
    .replace(CHASE_FILLER_RE, ' ').replace(/\s+/g, ' ').trim();
  return t !== '' && t.split(' ').length <= STATUS_SHAPE_MAX_WORDS && STATUS_SHAPE_WHOLE_RE.test(t);
}

/** Deterministic guard (operator 2026-11-08, vi-5569e5b8222c): Glance is for
 *  "what is happening" checks on the running work. A turn that asks a NEW
 *  question of its own - credentials, how-to, a fresh fact - or is simply
 *  long must go to a real helper. Fails TOWARD the helper: only a message
 *  with no such shape reaches the judge. Exact status chases never call this.
 *  Interrogative preempt superseded (2026-11-17, vi-f22b39ce3cf1):
 *  confirmation/tag questions now go to the judge, which receives the
 *  conversation's recent turns as context; the confidence floor (Addendum 2
 *  §5) and fail-open dispatch remain the safety net. */
export function asksNewQuestion(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = text.trim();
  if (!t) return false;
  if (t.length > GLANCE_MAX_ASK_CHARS) return true;
  if (SECRET_ASK_RE.test(t)) return true;
  if (NEW_ASK_RE.test(t)) return true;
  if (WH_START_RE.test(t) && !STATUS_WORD_RE.test(t) && !isStatusShapeQuestion(t)) return true;
  return false;
}

/** OPERATOR DECISION PENDING (2026-11-10, audit G13) — the ONE place this rule lives.
 *  An explicit steer pick ("Redirect now" = interrupt, "After current" = queue):
 *   - 'chase-still-answered' (recommended, shipped): an exact or filler-stripped
 *     status chase is STILL answered by Glance — interrupting work just to ask for
 *     status is the worst outcome; any other message with a pick skips Glance;
 *   - 'pick-always-skips': every message with a pick skips Glance.
 *  Flip = change this constant only; glance-precheck.test.ts N9a/N9b follow it. */
export type GlanceSteerPickRule = 'chase-still-answered' | 'pick-always-skips';
export const GLANCE_STEER_PICK_RULE: GlanceSteerPickRule = 'chase-still-answered';
export function glanceSkipsForSteerPick(rule: GlanceSteerPickRule, isChase: boolean): boolean {
  return rule === 'pick-always-skips' ? true : !isChase;
}

type TemplateLine = { line: string; basis: string };

function renderTemplateAnswer(bundle: EvidenceBundle, requestText: string): { summary: string; short: string; basis: string[] } {
  // One line per item, in priority order: a question waiting on the operator,
  // running work, background jobs, failures, then the newest finished turns.
  // Each line is one whole sentence; shapeGlanceAnswer enforces the bounds.
  const waiting: TemplateLine[] = [];
  const running: TemplateLine[] = [];
  const queued: EvidenceBundle['tasks'] = [];
  let transcribing = 0;
  const finished: TemplateLine[] = [];
  const jobs: TemplateLine[] = [];
  const label = (task: EvidenceBundle['tasks'][number]): string =>
    task.machine ? MACHINE_TURN_LABEL : task.requestText ? `"${firstSentence(task.requestText, 60)}"` : 'This task';

  for (const task of bundle.tasks) {
    const req = label(task);
    if (task.phase === 'running' || task.phase === 'asking') {
      const lastProg = task.lastProgress[task.lastProgress.length - 1];
      const prog = lastProg ? firstSentence(lastProg, 110) : '';
      running.push({
        line: `${req} is still running.${prog ? ' ' + prog : ''}`,
        basis: lastProg ? `task.progress ${task.taskId}` : `task ${task.taskId} state=running`,
      });
      if (task.pendingInput) {
        waiting.push({
          line: `It is waiting for your answer: ${firstSentence(task.pendingInput, 140)}`,
          basis: `input_request ${task.taskId}`,
        });
      }
    } else if (task.phase === 'active') {
      running.push({ line: `${req} is in progress.`, basis: `task ${task.taskId} state=${task.state}` });
    } else if (task.phase === 'queued') {
      queued.push(task);
    } else if (task.phase === 'transcribing') {
      transcribing += 1;
    } else if (task.phase === 'finished') {
      const result = outcomeSentence(task, 110);
      finished.push({ line: `${req} is done.${result ? ' ' + result : ''}`, basis: `task.completed ${task.taskId}` });
    } else if (task.phase === 'failed') {
      finished.push({ line: `${req} did not finish.`, basis: `task.${task.state} ${task.taskId}` });
    }
  }
  const queuedItems: TemplateLine[] = [];
  if (queued.length > 0) {
    const tail = running.length > 0 ? 'queued behind the running work.' : 'waiting to start.';
    const first = label(queued[0]); // bundle.tasks is oldest first
    const k = queued.length - 1;
    queuedItems.push({
      line: k === 0 ? `${first} is ${tail}` : `${first} and ${k} more ${k === 1 ? 'message' : 'messages'} are ${tail}`,
      basis: `queued ${queued.map((t) => t.taskId).join(',')}`,
    });
  }
  const transcribingItems: TemplateLine[] = transcribing === 0 ? [] : [{
    line: transcribing === 1 ? 'A voice message is still being transcribed.' : `${transcribing} voice messages are still being transcribed.`,
    basis: 'transcribing',
  }];

  for (const aw of bundle.asyncWork) {
    if (aw.state === 'running') {
      const silentMs = aw.lastTransitionAt ? Date.now() - Date.parse(aw.lastTransitionAt) : 0;
      if (silentMs > 15 * 60 * 1000) {
        jobs.push({ line: `A background job appears stuck, silent for about ${Math.round(silentMs / 60000)} minutes.`, basis: `async-work ${aw.laneId} stalled` });
      } else {
        const brief = aw.brief ? `: ${firstSentence(aw.brief, 100)}` : '';
        jobs.push({ line: `A background job is running${brief}`.replace(/[.…]*$/, '') + '.', basis: `async-work ${aw.laneId}` });
      }
    } else if (['blocked', 'failed', 'escalated'].includes(aw.state)) {
      const brief = aw.brief ? `: ${firstSentence(aw.brief, 100)}` : '';
      jobs.push({ line: `A background job ${aw.state}${brief}`.replace(/[.…]*$/, '') + '.', basis: `async-work ${aw.laneId} ${aw.state}` });
    }
  }

  // The ledger lists turns oldest first; show the newest first.
  const items = [...waiting, ...running.reverse(), ...queuedItems, ...transcribingItems, ...jobs, ...finished];
  if (items.length === 0) items.push({ line: 'No active work found in this conversation.', basis: 'no active tasks' });

  // One item = one short paragraph (it may hold two sentences: label + outcome).
  // Whole items only, at most GLANCE_MAX_LINES paragraphs / GLANCE_MAX_WORDS
  // words; the first item always survives.
  const picked: TemplateLine[] = [];
  let words = 0;
  for (const it of items) {
    const line = toPlainGlanceText(it.line).replace(/\s+/g, ' ').trim();
    const w = wordCount(line);
    if (picked.length >= GLANCE_MAX_LINES) break;
    if (picked.length > 0 && words + w > GLANCE_MAX_WORDS) break;
    picked.push({ line, basis: it.basis });
    words += w;
  }

  const summary = picked.map(p => p.line).join('\n\n');
  const short = shortFromShaped(summary, 200);
  const basis = picked.map(p => p.basis);

  return { summary, short, basis };
}

function buildWriterPrompt(bundle: EvidenceBundle, requestText: string, sideSession: SideSession | null): string {
  const lines = [
    'You are a concise status assistant. Answer the operator\'s quick question using ONLY the evidence below.',
    'Answer the question the operator actually asked FIRST, in one short sentence; add running-work status only if it is relevant to that question.',
    'At most 3 short plain sentences and about 60 words in total, each a complete sentence on its own line. No markdown, no bullets, no internal ids or codes, no clock times or timezones (the card shows the time).',
    'Mention staleness plainly ("quiet for about 20 minutes") when relevant. It is a quick summary, not a report.',
    '',
    '=== EVIDENCE ===',
    `As of: ${bundle.asOf}`,
  ];
  let taskIdx = 0;
  for (const task of bundle.tasks) {
    taskIdx++;
    lines.push(`Task ${taskIdx} [${task.phase}]: ${shownRequest(task) ?? '(no request)'}`);
    if (task.lastProgress.length) lines.push(`  Progress: ${task.lastProgress.slice(-3).join('; ')}`);
    if (task.pendingInput) lines.push(`  Awaiting input: ${task.pendingInput}`);
    if (task.resultSummary) lines.push(`  Result: ${task.resultSummary}`);
  }
  if (bundle.recentFinished?.length) {
    lines.push('Recent conversation turns (newest last):');
    for (const rt of bundle.recentFinished) {
      lines.push(`  Asked: ${rt.requestText ?? '(no request)'}`);
      if (rt.answerShort) lines.push(`  Answered: ${truncateWords(rt.answerShort, 100)}`);
    }
  }
  if (bundle.asyncWork.length) {
    lines.push('Async work:');
    let awIdx = 0;
    for (const aw of bundle.asyncWork) {
      awIdx++;
      const silentMs = aw.lastTransitionAt ? Date.now() - Date.parse(aw.lastTransitionAt) : 0;
      const stall = silentMs > 15 * 60 * 1000 ? ` (quiet for about ${Math.round(silentMs / 60000)} minutes)` : '';
      lines.push(`  Background job ${awIdx} [${aw.state}]${stall}${aw.brief ? ` - ${aw.brief}` : ''}`);
    }
  }
  if (bundle.transcriptTail && bundle.transcriptTail.length > 0) {
    lines.push('Worker transcript tail (newest assistant messages):');
    for (const msg of bundle.transcriptTail) {
      lines.push(`  ${truncateWords(msg, 300)}`);
    }
  }
  if (sideSession?.qa.length) {
    lines.push('Side Q&A so far:');
    for (const qa of sideSession.qa.slice(-3)) {
      lines.push(`  Q: ${qa.q}`);
      lines.push(`  A: ${qa.a}`);
    }
  }
  lines.push('', `=== QUESTION ===`, requestText);
  return lines.join('\n');
}

async function composeSideAnswer(
  bundle: EvidenceBundle,
  requestText: string,
  conversationId: string,
  ledgerPath: string,
  tenantId: string,
  writerDeps?: GlanceWriterDeps
): Promise<{ summary: string; short: string; basis: string[] } | null> {
  const sideSession = await loadSideSession(conversationId, ledgerPath, tenantId);
  const prompt = buildWriterPrompt(bundle, requestText, sideSession);

  // Tool-less writer chain (WP-G1h, ST-9): the family one-shot with no tools and
  // no secrets, then Groq, inside one deadline. The answer comes back RAW, so it
  // is redacted here — before it is delivered AND before it is recorded (m3).
  const raw = await runGlanceWriterChain(
    { prompt, ledgerPath, conversationId, tenantId, liveTaskIds: bundle.liveTaskIds },
    writerDeps
  );
  const answer = raw === null ? null : String(redactSecrets(raw));

  // No template floor (2026-11-08, vi-5569e5b8222c): when neither writer can
  // answer, return null — runGlancePreCheck maps a null outcome to
  // { verdict: 'dispatch' }, so a judged side-answer that cannot be composed
  // falls through to real routing. A per-task "your request X — done" dump
  // never answers the question that was asked.
  if (!answer) return null;

  const plain = shapeGlanceAnswer(answer);
  const short = shortFromShaped(plain, 200);
  const basis = [...new Set([
    ...bundle.tasks.flatMap(t => t.lastProgress.length ? [`task.progress ${t.taskId}`] : []),
    ...bundle.tasks.flatMap(t => t.pendingInput ? [`input_request ${t.taskId}`] : []),
    ...bundle.asyncWork.map(aw => `async-work ${aw.laneId}`),
  ])];

  return { summary: plain, short, basis };
}

/** Strip markdown, internal ids, UTC clauses, and machine furniture from Glance text. */
export function toPlainGlanceText(text: string): string {
  if (!text) return '';
  let out = text
    .replace(/(^|\n)#{1,6}\s+/g, '$1')
    .replace(/([—:;.])\s*#{1,6}\s+/g, '$1 ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    // An orphan (unclosed) `**` — a stored answer truncated mid-marker — is not
    // reachable by the pair regex; strip the residue too (byte-twin with the
    // app.js plainGlanceText JS twin; wave recheck F3, 2026-11-05).
    .replace(/\*\*/g, '')
    .replace(/\b_([^_]+)_\b/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\n|[,.;:—])\s*[•*+-]\s+/g, '$1 ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s*[\[(]\s*(?:vi-|tt-|cr-)[0-9a-f]{6,}\s*[\])]/g, '')
    .replace(/\b(?:vi-|tt-|cr-)[0-9a-f]{6,}\b:?/g, '')
    .replace(/\bt-\d+\b/g, '')
    .replace(/\bAI-\d+\b/gi, '')
    .replace(/\b(?:task\.progress|task\.completed|task\.failed|task\.routed|input_request|async-work)\s*\S*/gi, '')
    .replace(/(^|\n|[,.;:—])\s*[•*+-]\s*:\s*/g, '$1 ')
    .replace(/\(as of[^)\n]*\)/gi, '')
    .replace(/As of[^.\n]*UTC\.?/gi, '')
    .replace(/Based on:[^\n]*/gi, '')
    .replace(/Reply\s+["'“”`]?check["'“”`]?\s+to run this for real\.?/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,;!?])/g, '$1')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .trim();
  return out;
}

/** Truncate at word boundary, append ellipsis if cut. */
export function truncateWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace === -1) return cut + '…';
  return cut.slice(0, lastSpace) + '…';
}

/** True when the named task has reached a terminal state. */
async function wentTerminal(ledgerPath: string, taskId: string): Promise<boolean> {
  const db = openReadonly(ledgerPath);
  try {
    const row = db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
    return row ? ['done', 'failed', 'result_ready', 'cancelled'].includes(row.state) : false;
  } finally {
    db.close();
  }
}

/** The turn a Glance answer describes (operator decision 2026-11-10): newest
 *  running, else newest asking, else newest queued, else newest transcribing,
 *  else the conversation's live background run's turn. */
function pickGlanceTarget(bundle: EvidenceBundle): string | undefined {
  const newest = (phase: EvidenceBundle['tasks'][number]['phase']): string | undefined => {
    const c = bundle.tasks.filter((t) => t.phase === phase);
    if (c.length === 0) return undefined;
    return c.reduce((a, b) => (b.createdAt > a.createdAt || (b.createdAt === a.createdAt && b.taskId > a.taskId) ? b : a)).taskId;
  };
  return newest('running') ?? newest('asking') ?? newest('queued') ?? newest('transcribing') ?? newest('active')
    ?? bundle.asyncWork.find((aw) => typeof aw.taskId === 'string' && aw.taskId !== '')?.taskId ?? undefined;
}

/** G10 (2026-11-10): the side session remembers only DELIVERED answers — the
 *  typed-route hook calls this after task_complete.py --glance exits 0. Never throws. */
export async function recordGlanceAnswer(input: { conversationId: string; tenantId: string; question: string; answer: string }): Promise<void> {
  try {
    await appendSideSessionQA(input.conversationId, input.question, input.answer,
      join(paHome(), 'voice-inbox', 'ledger.sqlite'), input.tenantId);
  } catch (err) {
    log('warn', 'glance', `side-session write failed: ${err instanceof Error ? err.message : String(err)}`, {});
  }
}

export async function runGlancePreCheck(input: GlanceInput, deps: { writer?: GlanceWriterDeps } = {}): Promise<GlanceOutcome | null> {
  // NEVER-throws contract (brief 01): null on ANY failure — a missing/corrupt
  // ledger, a busy database, a bad read — the caller falls through to normal
  // placement, which is today's behavior. Glance may never break placement.
  try {
    const ledgerPath = join(paHome(), 'voice-inbox', 'ledger.sqlite');
    const db = openReadonly(ledgerPath);
    const isExactChase = isStatusChaseText(input.requestText) && !isFeedbackShapedText(input.requestText);
    // Audit G-4 (§4b-7, incident E8 vi-f6e4e5e82889): a status-SHAPE question
    // that misses the exact-chase list takes the same deterministic path —
    // template answer, steer-pick exemption, never the judge.
    const isStatusShape = !isExactChase && isStatusShapeQuestion(input.requestText);
    const chaseLike = isExactChase || isStatusShape;
    let tenantId: string;
    try {
      const row = db.prepare('SELECT tenant_id FROM tasks WHERE task_id = ?').get(input.taskId) as { tenant_id: string } | undefined;
      if (!row) return null;
      tenantId = row.tenant_id;

      const taskCols = (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map(c => c.name);
      if (taskCols.includes('steer_mode')) {
        const sm = db.prepare('SELECT steer_mode FROM tasks WHERE task_id = ?').get(input.taskId) as { steer_mode: string | null } | undefined;
        if ((sm?.steer_mode === 'queue' || sm?.steer_mode === 'interrupt')
          && glanceSkipsForSteerPick(GLANCE_STEER_PICK_RULE, chaseLike)) {
          log('info', 'glance', `skipped ${input.taskId}: the operator picked a steer mode`, {});
          return null;
        }
      }
      const evCols = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map(c => c.name);
      // Machine-written turns are skipped whatever the chase rule says: by the
      // origin stamp when there is one, else by the prompt's own opening words.
      if ((evCols.includes('payload_json') && receivedOriginIsSystem(db, input.taskId))
        || isMachineWrittenText(input.requestText)) {
        log('info', 'glance', `skipped ${input.taskId}: machine-written turn`, {});
        return null;
      }
    } finally {
      db.close();
    }



    const bundle = await gatherEvidenceBundle(ledgerPath, input.conversationId, tenantId, input.taskId);

    // Engagement gate (Addendum 2 §7): no live work in this conversation → step
    // aside without any model call; normal placement handles the message.
    const engaged = bundle.liveTaskIds.length > 0
      || bundle.asyncWork.some(aw => ['running', 'blocked'].includes(aw.state));
    if (!engaged) return null;

    // Addendum 3 §5: exact chases are template-first — no model call, no
    // dispatch fallback even without a TypeSafe key.
    // Misfire guard (2026-11-08, vi-5569e5b8222c): a NEW question of its own
    // (credentials, how-to, a fresh fact) is never a status check - it goes to
    // a real helper before the judge is even asked.
    if (!isExactChase && asksNewQuestion(input.requestText)) {
      return { verdict: 'dispatch', basis: [], asOf: bundle.asOf };
    }
    const verdict: GlanceVerdict = chaseLike ? 'answer' : await runJudgeGate(bundle, input.requestText);

    if (verdict === 'dispatch') return { verdict: 'dispatch', basis: [], asOf: bundle.asOf };
    const glanceFor = pickGlanceTarget(bundle);
    if (verdict === 'ack') {
      return {
        verdict: 'ack',
        answerSummary: 'Acknowledged.',
        answerShort: 'Acknowledged.',
        basis: [],
        asOf: bundle.asOf,
        ...(glanceFor ? { glanceFor } : {}),
      };
    }

    // Race rule, part 1 (design § Races): someone already answered the ping.
    if (await wentTerminal(ledgerPath, input.taskId)) {
      return { verdict: 'dispatch', basis: [], asOf: bundle.asOf };
    }

    let outcome: { summary: string; short: string; basis: string[] } | null = null;

    if (chaseLike) {
      outcome = renderTemplateAnswer(bundle, input.requestText);
    } else {
      outcome = await composeSideAnswer(bundle, input.requestText, input.conversationId, ledgerPath, tenantId, deps.writer);
    }

    if (!outcome) return { verdict: 'dispatch', basis: [], asOf: bundle.asOf };

    // Race rule, part 2: re-read the conversation's live tasks immediately
    // before answering. The writer can spend up to 60s; if every task that
    // was live when the bundle was gathered went terminal meanwhile, the real
    // completion card is the answer — discard ours and fall through.
    const stillLive: string[] = [];
    for (const id of bundle.liveTaskIds) {
      if (!(await wentTerminal(ledgerPath, id))) stillLive.push(id);
    }
    if (bundle.liveTaskIds.length > 0 && stillLive.length === 0) {
      log('info', 'glance', `race: every live task of ${input.conversationId} completed while composing; falling through`, {});
      return { verdict: 'dispatch', basis: [], asOf: bundle.asOf };
    }

    return {
      verdict: 'answer',
      answerSummary: outcome.summary,
      answerShort: outcome.short,
      basis: outcome.basis,
      asOf: bundle.asOf,
      sideSessionPath: join(glanceDir(), `${input.conversationId}.json`),
      ...(glanceFor ? { glanceFor } : {}),
    };
  } catch (err) {
    try {
      log('warn', 'glance', `pre-check failed open: ${err instanceof Error ? err.message : String(err)}`, {});
    } catch { /* logging must never break the fall-through */ }
    return null;
  }
}

export { isStatusChaseText, isFeedbackShapedText, readWorkerTranscriptTail, buildWriterPrompt };