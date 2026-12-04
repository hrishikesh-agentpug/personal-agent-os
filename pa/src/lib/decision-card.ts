/**
 * decision-card — the worker-less decision-task pattern, extracted (WP-RP13).
 *
 * ONE card transport call opens a born-done root task (the conversation); with
 * an `ask`, a second task joins that conversation and carries a single ask.
 * The decision task is created `received → running → awaiting_input` with
 * `routed_to` and `worker_dispatch_id` NULL, so an answer never becomes a
 * route-queue steer and no fallback arm ever sees it. The three ledger writes
 * happen inside ONE transaction — a half-built decision task is never visible.
 *
 * This module is the ONE home of the pattern: the nightly review's opener is
 * moving its tenant rule here (`resolveOperatorTenant`, the moved
 * `resolveTenant`) and the routing-policy cycle consumes the three functions
 * below. Converging the review's own task-complete helper onto
 * `completeDecisionTask` is filed debt, not a second copy to grow here.
 *
 * Contract: SPEC §2.8 (the pinned shapes) and §4.16. Every function NEVER
 * throws — a failure is `ok: false`, or a `closed` answer with its reason.
 */
import { join, resolve as resolvePath } from 'path';
import { spawn } from 'child_process';
import { readFile } from 'fs/promises';
import { defaultPwaCardTransport } from './operator-output.js';
import type { CardTransport } from './operator-output.js';
import { defaultLoadVoiceInboxModules } from './voice-inbox-transcribe.js';
import { voiceInboxLedgerPath, tenantRole } from './voice-inbox-ledger.js';
import { log } from './log.js';
import { repoRootFromModule } from './git-root.js';
import { paHome } from '../paths.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** One step of a form ask (WP-12, 2026-11-23): a per-item choice the pwa
 *  renders as a card form. `note` is REQUIRED on every option (the
 *  task_input.py form contract's FORM_OPTION_NOTE_MAX rule — an option
 *  without a note is a create-side validation error, never a display hint). */
export interface DecisionFormStep {
  id: string;
  title: string;
  decide: string;
  options: Array<{ label: string; note: string }>;
  preselected?: string;
}

export interface OpenDecisionCardInput {
  /** The skill the card belongs to (`task_complete.py --create --skill`). */
  skill: string;
  title: string;
  body: string;
  short: string;
  homeTopic: string;
  /** The decision question. Absent ⇒ a notice card (nothing to answer).
   *  `options` asks ONE choice (`kind: 'choice'`); `steps` asks a form with
   *  one choice per step (`kind: 'form'`, `params: { steps }`). */
  ask?: { prompt: string; options: string[] } | { prompt: string; steps: DecisionFormStep[] };
  /** The decision task's ledger request text. */
  requestText: string;
}

export interface OpenDecisionCardResult {
  ok: boolean;
  /** The card's root task id — the conversation the decision task joins. */
  conversationId?: string;
  /** The decision task (without an ask: the card's own task). */
  taskId?: string;
  /** The pending input request carrying the ask. */
  requestId?: string;
  tenantId?: string;
  reason?: string;
}

export type DecisionAnswer =
  | { status: 'pending' }
  | { status: 'answered'; value: string }
  | { status: 'closed'; why: 'cancelled' | 'expired' | 'missing' | 'unreadable' };

/** Injectable dependencies — every one defaults to the real implementation. */
export interface DecisionCardDeps {
  cardFn?: CardTransport;
  loadModules?: typeof defaultLoadVoiceInboxModules;
  repoRootFn?: () => string;
  paHomeFn?: () => string;
  readFileFn?: typeof readFile;
  spawnFn?: typeof spawn;
}

const getCardFn = (deps: DecisionCardDeps) => deps.cardFn ?? defaultPwaCardTransport;
const getLoadModules = (deps: DecisionCardDeps) => deps.loadModules ?? defaultLoadVoiceInboxModules;
const getPaHome = (deps: DecisionCardDeps) => deps.paHomeFn ?? paHome;
const getReadFile = (deps: DecisionCardDeps) => deps.readFileFn ?? readFile;
const getSpawn = (deps: DecisionCardDeps) => deps.spawnFn ?? spawn;

/** The repo root behind the plain-string seam. `repoRootFromModule` is async at
 *  this tree, so the injected seam and the default go through one door. */
async function resolveRepoRoot(deps: DecisionCardDeps): Promise<string> {
  return deps.repoRootFn ? deps.repoRootFn() : repoRootFromModule(__filename);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function pythonCommand(): string {
  return process.env.PA_PYTHON ?? 'python';
}

/**
 * The ledger members this module drives. `voice-inbox-transcribe.ts`'s loader
 * types `modules.ledger` by the members the transcribe job alone needs, because
 * voice-inbox ships no `.d.ts`; the task/ask members are declared here, at the
 * one seam that touches them (the same adapter role `auth/ledger-bridge.ts`
 * plays, with its members spelled instead of `any`).
 */
interface DecisionLedger {
  openLedger(dbPath: string): any;
  createTask(db: any, tenantId: string, input: { source: string; requestText: string; conversationId?: string }): { task_id: string };
  transitionTask(
    db: any,
    tenantId: string,
    taskId: string,
    toState: string,
    input: { eventKind: string; eventPayload?: Record<string, unknown> },
  ): unknown;
  createInputRequest(
    db: any,
    tenantId: string,
    taskId: string,
    input: { kind: string; prompt: string; params: unknown },
  ): { request: { request_id: string } };
  getInputRequest(
    db: any,
    tenantId: string,
    taskId: string,
    requestId: string,
  ): { status: string; answer_pointer: string | null } | undefined;
}

// ---------------------------------------------------------------------------
// Tenant (moved verbatim from self-improver-review.ts)
// ---------------------------------------------------------------------------

/** The task_complete.py tenant rule (A-D13): PA_VOICE_INBOX_TENANT wins, then
 *  PA_OPERATOR_USER_ID (env, then secrets.env), then the single OPERATOR-role
 *  tenants row (C33; never a member) — the resolved id is verified against
 *  the tenants table so a mistyped override can never write to the wrong
 *  tenant. */
export async function resolveOperatorTenant(db: any, ph: string): Promise<string | undefined> {
  const envTenant = (process.env.PA_VOICE_INBOX_TENANT || '').trim();
  let tenantId = envTenant;
  if (!tenantId) {
    let operatorId = (process.env.PA_OPERATOR_USER_ID || '').trim();
    if (!operatorId) {
      try {
        const raw = await readFile(join(ph, 'secrets.env'), 'utf8');
        for (const line of raw.split('\n')) {
          const m = line.match(/^\s*PA_OPERATOR_USER_ID\s*=\s*(.+?)\s*$/);
          if (m) {
            operatorId = m[1].trim().replace(/^["']|["']$/g, '');
            break;
          }
        }
      } catch {
        // no secrets.env — fall through to the tenants table
      }
    }
    if (operatorId) tenantId = `t-${operatorId}`;
  }
  if (!tenantId) {
    // Account isolation C33 sibling (2026-11-23): the table fallback names the
    // ONE operator-role tenant (fail-closed role reader: an unreadable role is
    // not operator), never "the only row" — a member must never receive an
    // operator decision card. None or several ⇒ nothing is delivered.
    const rows = db.prepare('SELECT tenant_id FROM tenants').all() as Array<{ tenant_id: string }>;
    const operators = rows.filter((r) => tenantRole(db, r.tenant_id) === 'operator');
    if (operators.length === 1) {
      tenantId = operators[0].tenant_id;
    } else {
      log('warn', 'decision-card', 'decision card not delivered: no single operator-role tenant resolved (a member tenant is never a fallback)', {
        tenantRows: rows.length,
        operatorTenants: operators.length,
      });
    }
  }
  if (!tenantId) return undefined;
  const exists = db.prepare('SELECT 1 FROM tenants WHERE tenant_id = ?').get(tenantId);
  return exists ? tenantId : undefined;
}

// ---------------------------------------------------------------------------
// Open / read / complete
// ---------------------------------------------------------------------------

/** Open a decision card. Without `ask` it is a notice card and stops there.
 *  Never throws. */
export async function openDecisionCard(
  input: OpenDecisionCardInput,
  deps: DecisionCardDeps = {},
): Promise<OpenDecisionCardResult> {
  let db: any;
  try {
    const repoRoot = await resolveRepoRoot(deps);
    const modules = await getLoadModules(deps)(repoRoot);
    const ledger = modules.ledger as unknown as DecisionLedger;
    db = ledger.openLedger(voiceInboxLedgerPath());
    const ph = getPaHome(deps)();

    const tenantId = await resolveOperatorTenant(db, ph);
    if (!tenantId) {
      return { ok: false, reason: 'the operator tenant could not be resolved' };
    }

    const card = await getCardFn(deps)(
      {
        skill: input.skill,
        title: input.title,
        body: input.body,
        short: input.short,
        homeTopic: input.homeTopic,
        quiet: true,
      },
      { repoRoot, paHomeDir: ph },
    );
    if (!card.ok || !card.taskId) {
      return { ok: false, tenantId, reason: card.reason ?? card.detail ?? 'card-failed' };
    }
    const conversationId = card.taskId;

    const ask = input.ask;
    if (!ask) {
      return { ok: true, conversationId, taskId: conversationId, tenantId };
    }

    // ONE transaction: createTask → transitionTask('running') →
    // createInputRequest. routed_to and worker_dispatch_id stay NULL.
    // The form variant (WP-12, 2026-11-23) changes ONLY the input request:
    // kind 'form' with params.steps — the task/transaction shape is shared.
    const isForm = 'steps' in ask;
    const tx = db.transaction(() => {
      const task = ledger.createTask(db, tenantId, {
        source: 'text',
        requestText: input.requestText,
        conversationId,
      });
      ledger.transitionTask(db, tenantId, task.task_id, 'running', {
        eventKind: 'task.progress',
        eventPayload: { step: 'decision' },
      });
      const created = ledger.createInputRequest(db, tenantId, task.task_id, {
        kind: isForm ? 'form' : 'choice',
        prompt: ask.prompt,
        params: isForm ? { steps: ask.steps } : { options: ask.options },
      });
      return { taskId: task.task_id, requestId: created.request.request_id };
    });
    const { taskId, requestId } = tx();

    return { ok: true, conversationId, taskId, requestId, tenantId };
  } catch (err) {
    return { ok: false, reason: errMsg(err) };
  } finally {
    try {
      db?.close();
    } catch {
      // already closed — a ledger close failure never changes the outcome
    }
  }
}

/** Read a decision card's answer. An `answered` request is only trusted when
 *  its pointer IS `<paHome>/voice-inbox/answers/<taskId>/<requestId>.txt`, so
 *  a stored pointer can never read an arbitrary file. Never throws. */
export async function readDecisionAnswer(
  ref: { tenantId: string; taskId: string; requestId: string },
  deps: DecisionCardDeps = {},
): Promise<DecisionAnswer> {
  let db: any;
  try {
    const modules = await getLoadModules(deps)(await resolveRepoRoot(deps));
    const ledger = modules.ledger as unknown as DecisionLedger;
    db = ledger.openLedger(voiceInboxLedgerPath());

    const row = ledger.getInputRequest(db, ref.tenantId, ref.taskId, ref.requestId);
    if (!row) return { status: 'closed', why: 'missing' };
    if (row.status === 'pending') return { status: 'pending' };
    if (row.status === 'cancelled') return { status: 'closed', why: 'cancelled' };
    if (row.status === 'expired') return { status: 'closed', why: 'expired' };
    if (row.status !== 'answered') return { status: 'closed', why: 'unreadable' };

    const pointer = row.answer_pointer;
    if (typeof pointer !== 'string' || pointer.trim() === '') {
      return { status: 'closed', why: 'unreadable' };
    }
    const expected = join(resolvePath(getPaHome(deps)()), 'voice-inbox', 'answers', ref.taskId, `${ref.requestId}.txt`);
    if (resolvePath(pointer) !== resolvePath(expected)) {
      return { status: 'closed', why: 'unreadable' };
    }
    const value = await getReadFile(deps)(resolvePath(pointer), 'utf8');
    return { status: 'answered', value: value.trim() };
  } catch {
    return { status: 'closed', why: 'unreadable' };
  } finally {
    try {
      db?.close();
    } catch {
      // already closed — a ledger close failure never changes the outcome
    }
  }
}

/**
 * Close a voice-inbox task with `task_complete.py --task <id>`. THE one spawn
 * for a worker-less close — `completeDecisionTask` below is its tenant-pinned
 * wrapper, never a second copy.
 *
 * `ref.tenantId` is OPTIONAL on purpose: `task_complete.py --task` resolves
 * the tenant from the row itself, so a caller that already knows which task it
 * is closing (the orchestration-turn close job, which reads its task ids from
 * the async-work registry) passes no override and gets the row's own tenant.
 *
 * `ref.leaveBatchOpen` (batch-coverage 2026-11-09): a worker-less closer cannot
 * declare which messages of a batched turn its text answers, and the script
 * REFUSES a batch-anchor close that leaves a live member undeclared - so a
 * runtime close of a dead run's turn passes `--uncovered-all` (only `--task`
 * closes; every other open message stays open for its own turn). Without it a
 * batch anchor could never be closed here and the caller would retry forever.
 *
 * Fixed env for every caller: no attention ping (the ledger row IS the card),
 * no worker-dispatch identity (this is not a worker run — the routed-ask
 * loopback guard reads that variable), and PA_HOME. Never throws.
 */
export async function completeVoiceTask(
  ref: { taskId: string; tenantId?: string; leaveBatchOpen?: boolean },
  summary: string,
  short: string,
  deps: DecisionCardDeps = {},
): Promise<boolean> {
  const ph = getPaHome(deps)();
  const script = join(await resolveRepoRoot(deps), 'projects', 'voice-inbox', 'scripts', 'task_complete.py');
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.PA_NOTIFY_DISABLED = '1';
  delete env.PA_WORKER_DISPATCH_ID;
  if (ref.tenantId !== undefined) env.PA_VOICE_INBOX_TENANT = ref.tenantId;
  env.PA_HOME = ph;

  return new Promise<boolean>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = getSpawn(deps)(pythonCommand(), [script, '--task', ref.taskId, '--summary', summary, '--short', short, ...(ref.leaveBatchOpen === true ? ['--uncovered-all'] : [])], {
        windowsHide: true,
        env,
      });
    } catch {
      resolve(false);
      return;
    }
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

/** Complete a decision task under the review's env rules: no attention ping
 *  (the ledger row IS the card), no worker-dispatch identity, the resolved
 *  tenant, and PA_HOME. A thin wrapper over `completeVoiceTask` — the tenant
 *  override is the only thing it adds. Never throws. */
export async function completeDecisionTask(
  ref: { tenantId: string; taskId: string },
  summary: string,
  short: string,
  deps: DecisionCardDeps = {},
): Promise<boolean> {
  return completeVoiceTask({ taskId: ref.taskId, tenantId: ref.tenantId }, summary, short, deps);
}
