/**
 * Voice-inbox transcription drain (2026-09-16) — the bot-process scheduler for
 * deterministic transcription. The telegram bot calls kick() once per poll
 * iteration, synchronously and never awaited, right before its route drain.
 * kick() never throws and never awaits: it scans the ledger (at most once per
 * DRAIN_SCAN_MIN_INTERVAL_MS) and starts at most DRAIN_MAX_CONCURRENT
 * fire-and-forget attempts through the ONE shared transcription action
 * (voice-inbox-transcribe.ts). Each attempt carries a hard deadline that frees
 * its slot even if its promise never settles, so a hung transcription can
 * never stall the poll tick, Telegram delivery or later voice tasks (the
 * 2026-09-15 catchup lane wedge was an unbounded await on a shared tick).
 * Nothing on this path awaits a log flush or updateJobState: log() is
 * fire-and-forget and the operator page is detached.
 *
 * WP-6 v2 (2026-10-15) — the refused-write-back successor mint: a transcript
 * that lands AFTER the row left `transcribing` (the vi-76436af05686 class —
 * a concurrent writer marked the row `transcribe_failed` mid-attempt, groq
 * returned ok, and task_transcribe.py's transcribing-only UPDATE predicate
 * refused the write-back) was silently discarded. The drain now captures the
 * refused payload at its own runScript composition — the attempt sidecar
 * deliberately never carries transcript text, so that argv is the only place
 * the orphaned transcript still exists — and, when the row is genuinely
 * `transcribe_failed`, mints the ledger's OWN recovery shape: createTask with
 * `retryOf` (the v14 doctrine — a failure never resumes; its retry is a NEW
 * task), request text = the transcript, then the inbox placement marker so
 * the normal pipeline routes and dispatches it. The failed row stays terminal:
 * ledger.ts TASK_TRANSITIONS is untouched by design. createTask's retried_by
 * stamp is the atomic idempotency guard — a repeated mint for the same
 * predecessor refuses in-transaction.
 *
 * Retranscribe mint (2026-10-18) — the API route
 * (POST /tasks/:id/retranscribe, projects/voice-inbox/src/routes.ts) re-runs a
 * `transcribe_failed` voice task's SAVED audio through this drain instead of
 * forcing a re-record: mintRetranscribeTask below mints the same retryOf
 * recovery shape, carries the ORIGINAL request_text and audio, and the
 * successor is born `transcribing` so kick() picks it up with zero new
 * scheduling. Same atomic retried_by idempotency boundary.
 *
 * Dictation arm (dictation-bubble WP-2, 2026-11-02) — the SAME drain serves a
 * SECOND queue source: pending dictation records under
 * `<PA_HOME>/voice-inbox/dictation/<id>/record.json` (SPEC §2 D1/D3). It is
 * strictly additive inside kick(): the task scan runs first and untouched,
 * then dictations are scanned oldest-first and started through the SAME slot
 * budget (DRAIN_MAX_CONCURRENT) and the SAME blackboard claim family
 * (`voice-inbox-transcribe:dictation:<id>`). Transcription is the ONE
 * implementation (`defaultTranscribe`, the injected `transcribeFn` seam) and
 * the result lands in the RECORD (done + text, or failed + error) — never a
 * ledger row, never a queue entry, never a conversation, and never
 * task_transcribe.py (it writes task rows and has no task to write here).
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { log } from './log.js';
import {
  cleanupDictationText,
  writeDictationCleanupNote,
  type DictationCleanupOutcome,
} from './dictation-cleanup.js';
import { loadSecrets } from '../secrets.js';
import { notifyUser } from './notify.js';
import { paHome } from '../paths.js';
import { repoRootFromModule } from './git-root.js';
import { readVoiceInboxRoutingFileConfig } from './voice-inbox-routing-config.js';
import { ROUTE_QUEUE_FILENAME } from './route-queue-drain.js';
import { voiceInboxLedgerPath, voiceInboxTaskStates, type VoiceInboxTaskState } from './voice-inbox-ledger.js';
import {
  completeDictation,
  claimDictation,
  dictationAudioPath,
  dictationRoot,
  scanPendingDictations,
  stripDictationDeliveryPrefix,
  type PendingDictation,
} from './dictation-records.js';
import {
  WORKER_SCRIPT_TIMEOUT_MS,
  DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS,
  DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS,
  envMs,
  envCount,
  openReadonly,
  openLedgerForWrite,
  findAudioFile,
  fileSize,
  defaultRunScript,
  defaultTranscribe,
  defaultLoadVoiceInboxModules,
  acquireTranscribeClaim,
  transcribeVoiceInboxTask,
  readInfraFailureMarkers,
  retryBackoffMs,
  transcribeAttemptDue,
  infraBoundReached,
  type InfraMarkers,
  type RunScriptFn,
  type TranscribeClaim,
  type TranscribeFn,
  type TranscribeOutcome,
} from './voice-inbox-transcribe.js';

const MODULE = 'voice-inbox-transcribe-drain';

export const DRAIN_SCAN_MIN_INTERVAL_MS = 5_000;
export const DRAIN_MAX_CONCURRENT = 3;
/** 600 s since 2026-11-25: aligns with DEFAULT_TRANSCRIBE_TIMEOUT_MS in
 * voice-inbox-transcribe.ts — the tighter 300 s drain default killed attempts
 * whose cold python startup stalled on a machine starved by kernel paging.
 * PA_VOICE_INBOX_TRANSCRIBE_DRAIN_TIMEOUT_MS still overrides. */
export const DEFAULT_DRAIN_TRANSCRIBE_TIMEOUT_MS = 600_000;
export const DRAIN_ATTEMPT_MARGIN_MS = 60_000;
export const CLAIM_BUSY_RETRY_MS = 30_000;
export const DRAIN_CANDIDATE_LIMIT = 50;

/** Dictation claim key prefix: acquireTranscribeClaim prefixes
 *  `voice-inbox-transcribe:`, so a dictation claim resource is
 *  `voice-inbox-transcribe:dictation:<id>` (SPEC §2 D3) while the task claim
 *  stays `voice-inbox-transcribe:<task_id>` — the task shape is untouched. */
export const DICTATION_CLAIM_KEY_PREFIX = 'dictation:';
/** Cloud provider order for dictation — the same chain the task arm passes. */
export const DICTATION_CLOUD_ORDER = 'groq,openai,deepgram';

export function drainTranscribeTimeoutMs(): number {
  return envMs('PA_VOICE_INBOX_TRANSCRIBE_DRAIN_TIMEOUT_MS', DEFAULT_DRAIN_TRANSCRIBE_TIMEOUT_MS);
}

/** Exec timeout + two task_transcribe.py calls + margin: past this an attempt's
 *  slot is freed whether or not its promise ever settles. */
export function drainAttemptDeadlineMs(transcribeTimeoutMs: number): number {
  return transcribeTimeoutMs + 2 * WORKER_SCRIPT_TIMEOUT_MS + DRAIN_ATTEMPT_MARGIN_MS;
}

export interface TranscribingCandidate {
  task_id: string;
  tenant_id: string;
  created_at: string;
}

/** transcribing tasks with no worker_resource, oldest first. Read-only; an
 *  absent ledger is silently empty; a read error warns and returns []. */
export function selectTranscribingCandidates(dbPath: string): TranscribingCandidate[] {
  if (!existsSync(dbPath)) return [];
  let db: Database.Database | undefined;
  try {
    db = openReadonly(dbPath);
    return db
      .prepare(
        `SELECT task_id, tenant_id, created_at FROM tasks
         WHERE state = 'transcribing' AND (worker_resource IS NULL OR worker_resource = '')
         ORDER BY created_at ASC
         LIMIT ?`
      )
      .all(DRAIN_CANDIDATE_LIMIT) as TranscribingCandidate[];
  } catch (err) {
    log('warn', MODULE, 'transcribing scan failed; failing open', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}

/** The bot route drain's hold lookup (taskStatesFn). Empty map — meaning
 *  "hold nothing, inject as before" — when the
 *  ledger file does not exist (avoids the accessor's missing-file warn). */
export function voiceInboxRouteHoldStates(taskIds: readonly string[]): Map<string, VoiceInboxTaskState> {
  if (!existsSync(voiceInboxLedgerPath())) return new Map();
  return voiceInboxTaskStates(taskIds);
}

// --- WP-6 v2: the refused-write-back successor mint (2026-10-15) ---------------

export type MintTranscribeSuccessorResult =
  | { minted: true; taskId: string }
  | { minted: false; reason: string };

/** The members of voice-inbox's compiled ledger/bridge-writer the mint calls —
 *  typed locally over the same computed-specifier dynamic import that
 *  defaultLoadVoiceInboxModules uses (voice-inbox ships no .d.ts). createTask's
 *  validation lives in the producer; the mint passes the retryOf-linked shape
 *  routes.ts's retryOneFailure creates. */
interface MintLedgerModule {
  createTask(
    db: Database.Database,
    tenantId: string,
    input: {
      source: 'voice' | 'text';
      requestText: string;
      transcript?: string;
      /** INSERT-time state; 'transcribing' is the only legal non-default value
       *  (the retranscribe mint's successor is born waiting for its transcript,
       *  exactly like the voice upload create and the thread-retry path). */
      initialState?: 'transcribing';
      conversationId?: string;
      retryOf?: string;
      surface?: 'phone' | 'desktop';
    }
  ): { task_id: string };
  /** Only used by the retranscribe mint's storage-failure rescue: move the
   *  just-created successor back to transcribe_failed when its audio copy
   *  failed (the routes.ts markRetryStorageFailed precedent — a retry never
   *  sits in `transcribing` without its recording). */
  transitionTask(
    db: Database.Database,
    tenantId: string,
    taskId: string,
    to: 'transcribe_failed',
    input: { eventKind: 'task.failed'; eventPayload?: Record<string, unknown> }
  ): unknown;
}

interface MintBridgeWriterModule {
  appendRouteEntry(
    queuePath: string,
    input: { taskId: string; tenantId: string; chatId: number; threadId: number; text: string }
  ): Promise<unknown>;
  buildInboxRouteMarkerText(taskId: string): string;
}

async function defaultLoadMintModules(
  repoRoot: string
): Promise<{ ledger: MintLedgerModule; bridgeWriter: MintBridgeWriterModule }> {
  const dist = join(repoRoot, 'projects', 'voice-inbox', 'dist');
  const ledger = (await import(pathToFileURL(join(dist, 'ledger.js')).href)) as unknown as MintLedgerModule;
  const bridgeWriter = (await import(pathToFileURL(join(dist, 'bridge-writer.js')).href)) as unknown as MintBridgeWriterModule;
  return { ledger, bridgeWriter };
}

export interface MintTranscribeSuccessorIo {
  ledgerPath: string;
  /** The telegram-side route-queue file — bridge-writer's appendRouteEntry
   *  resolves the entry's channel itself and writes that channel's own file
   *  (writer-side demux, channel wave W2). */
  queuePath: string;
  /** voice_inbox.inbox_topic: the inbox placement marker's destination key. */
  inboxTopic?: string;
  /** Test override; default loads the built voice-inbox dist. */
  loadModulesFn?: (
    repoRoot: string
  ) => Promise<{ ledger: MintLedgerModule; bridgeWriter: MintBridgeWriterModule }>;
}

/** Mint the successor of a transcription whose write-back was refused because
 *  the row had already left `transcribing` for `transcribe_failed` — the
 *  vi-76436af05686 orphan: a successful transcript today discarded with the
 *  refused `--transcript` call. The successor is the ledger's OWN recovery
 *  shape ("nothing ever resumes a failure — a Retry creates a NEW task",
 *  ledger.ts v14 doctrine): createTask with `retryOf`, source 'voice', the
 *  transcript as both transcript and request text, the predecessor's
 *  conversation (and surface, mirroring retryOneFailure). The failed row STAYS
 *  terminal — no state-machine edge is added anywhere.
 *
 *  Idempotency is two-layered: the `retried_by` pre-check here (a cheap read),
 *  and createTask's in-transaction `retried_by IS NULL AND state IN
 *  ('failed','transcribe_failed')` stamp, whose refusal (changes !== 1) rolls
 *  back the whole create — a repeated or concurrent mint for the same
 *  predecessor can never produce two successors.
 *
 *  After the create: the predecessor's audio is copied into the successor's
 *  files dir (playback stays honest; the predecessor keeps its copy) and the
 *  inbox placement marker is appended so the normal route pipeline places and
 *  dispatches the successor. A lost queue append is tolerated the same way
 *  routes.ts tolerates one — the task stays `received`, which is exactly the
 *  state the fallback's never-routed arm recovers. Never throws for an
 *  expected refusal; the caller's catch is for real faults. */
export async function mintTranscribeSuccessorTask(
  predecessor: { task_id: string; tenant_id: string },
  transcript: string,
  io: MintTranscribeSuccessorIo,
  repoRoot: string
): Promise<MintTranscribeSuccessorResult> {
  const trimmed = transcript.trim();
  if (trimmed.length === 0) {
    return { minted: false, reason: 'empty-transcript' };
  }

  let row:
    | { state: string; conversation_id: string; retried_by: string | null; surface: string | null }
    | undefined;
  let db: Database.Database | undefined;
  try {
    db = openReadonly(io.ledgerPath);
    row = db
      .prepare('SELECT state, conversation_id, retried_by, surface FROM tasks WHERE tenant_id = ? AND task_id = ?')
      .get(predecessor.tenant_id, predecessor.task_id) as typeof row;
  } catch (err) {
    log('warn', MODULE, 'transcribe-successor-predecessor-read-failed', {
      taskId: predecessor.task_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { minted: false, reason: 'predecessor-read-failed' };
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
  if (row === undefined) {
    return { minted: false, reason: 'predecessor-vanished' };
  }
  if (row.state !== 'transcribe_failed') {
    // The row is alive somewhere else — still transcribing (the refusal was a
    // busy-ledger transient), already received via another winner. Never mint
    // over a live task.
    return { minted: false, reason: `state-${row.state}` };
  }
  if (row.retried_by !== null) {
    return { minted: false, reason: 'already-retried' };
  }

  let modules: { ledger: MintLedgerModule; bridgeWriter: MintBridgeWriterModule };
  try {
    modules = io.loadModulesFn
      ? await io.loadModulesFn(repoRoot)
      : await defaultLoadMintModules(repoRoot);
  } catch (err) {
    log('warn', MODULE, 'transcribe-successor-modules-unavailable', {
      taskId: predecessor.task_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { minted: false, reason: 'voice-inbox-dist-unavailable' };
  }

  let successorId: string;
  try {
    db = openLedgerForWrite(io.ledgerPath);
    const created = modules.ledger.createTask(db, predecessor.tenant_id, {
      source: 'voice',
      transcript: trimmed,
      requestText: trimmed,
      conversationId: row.conversation_id,
      retryOf: predecessor.task_id,
      ...(row.surface === 'phone' || row.surface === 'desktop' ? { surface: row.surface } : {}),
    });
    successorId = created.task_id;
  } catch (err) {
    // createTask's retried_by stamp refusing a concurrent winner is the
    // idempotency backstop, not a failure — nothing was written.
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('not an unresolved failure')) {
      return { minted: false, reason: 'already-retried' };
    }
    log('warn', MODULE, 'transcribe-successor-create-refused', {
      taskId: predecessor.task_id,
      error: message,
    });
    return { minted: false, reason: 'create-refused' };
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }

  const audioPath = findAudioFile(predecessor.task_id);
  if (audioPath !== undefined) {
    try {
      const destDir = join(paHome(), 'voice-inbox', 'files', successorId);
      mkdirSync(destDir, { recursive: true });
      copyFileSync(audioPath, join(destDir, basename(audioPath)));
    } catch (err) {
      log('warn', MODULE, 'transcribe-successor-audio-copy-failed', {
        taskId: successorId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const topic = io.inboxTopic?.trim() ?? '';
  const split = /^(-?\d+)_(\d+)$/.exec(topic);
  if (split === null) {
    log('warn', MODULE, 'transcribe-successor-no-inbox-topic', { taskId: successorId });
  } else {
    try {
      await modules.bridgeWriter.appendRouteEntry(io.queuePath, {
        taskId: successorId,
        tenantId: predecessor.tenant_id,
        chatId: Number(split[1]),
        threadId: Number(split[2]),
        text: modules.bridgeWriter.buildInboxRouteMarkerText(successorId),
      });
    } catch (err) {
      log('warn', MODULE, 'transcribe-successor-queue-append-failed', {
        taskId: successorId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  log('info', MODULE, 'transcribe-successor-minted', {
    refId: `s-${randomBytes(6).toString('hex')}`,
    predecessorTaskId: predecessor.task_id,
    successorTaskId: successorId,
    chars: trimmed.length,
  });
  return { minted: true, taskId: successorId };
}

// --- retranscribe mint (failed voice notes reuse their audio) ---------------

/** The audio.<ext> of a task's own files dir under an explicit files root —
 *  the same `/^audio\./i` contract voice-inbox-transcribe.ts's findAudioFile
 *  applies against paHome; this variant takes the root as an argument so the
 *  caller (the API route) scopes the search to ITS OWN files dir instead of
 *  the process-wide paHome. */
function findAudioFileIn(filesRoot: string, taskId: string): string | undefined {
  const dir = join(filesRoot, taskId);
  try {
    const entries = readdirSync(dir);
    const audio = entries.find((f) => /^audio\./i.test(f));
    return audio ? join(dir, audio) : undefined;
  } catch {
    return undefined;
  }
}

export interface MintRetranscribeIo {
  ledgerPath: string;
  /** The telegram-side route-queue file — same writer-side demux contract as
   *  MintTranscribeSuccessorIo.queuePath. */
  queuePath: string;
  /** voice_inbox.inbox_topic: the inbox placement marker's destination key. */
  inboxTopic?: string;
  /** The voice-inbox files root containing per-task dirs
   *  (`<taskId>/audio.<ext>`). The API route passes its own files dir. */
  filesRoot: string;
  /** Test override; default loads the built voice-inbox dist. */
  loadModulesFn?: (
    repoRoot: string
  ) => Promise<{ ledger: MintLedgerModule; bridgeWriter: MintBridgeWriterModule }>;
}

/** Mint the retranscribe successor of a `transcribe_failed` voice task: the
 *  ledger's OWN recovery shape (createTask with `retryOf`, the v14 doctrine —
 *  a failure never resumes; its retry is a NEW task) carrying the ORIGINAL
 *  request_text (there is no transcript — that is the point) and the ORIGINAL
 *  AUDIO, born straight into `transcribing` (createTask's
 *  initialState — the same INSERT-time state the thread-retry path uses), so
 *  the shared transcription drain picks it up with zero new scheduling. The
 *  failed row stays terminal: ledger.ts TASK_TRANSITIONS is untouched.
 *
 *  Idempotency is the same two-layered guard as the refused-write-back mint:
 *  the `retried_by` pre-check here, and createTask's in-transaction
 *  `retried_by IS NULL AND state IN ('failed','transcribe_failed')` stamp,
 *  whose refusal (changes !== 1) rolls back the whole create — a repeated or
 *  concurrent retranscribe of the same predecessor can never produce two
 *  successors.
 *
 *  If the audio copy fails after the create, the successor is moved back to
 *  `transcribe_failed` (routes.ts's markRetryStorageFailed precedent — a
 *  retry never sits in `transcribing` without its recording) and nothing is
 *  reported minted. The inbox placement marker is appended LAST, exactly as
 *  the refused-write-back mint does. Never throws for an expected refusal. */
export async function mintRetranscribeTask(
  predecessor: { task_id: string; tenant_id: string },
  io: MintRetranscribeIo,
  repoRoot: string
): Promise<MintTranscribeSuccessorResult> {
  let row:
    | { state: string; request_text: string; conversation_id: string; retried_by: string | null; surface: string | null }
    | undefined;
  let db: Database.Database | undefined;
  try {
    db = openReadonly(io.ledgerPath);
    row = db
      .prepare(
        'SELECT state, request_text, conversation_id, retried_by, surface FROM tasks WHERE tenant_id = ? AND task_id = ?'
      )
      .get(predecessor.tenant_id, predecessor.task_id) as typeof row;
  } catch (err) {
    log('warn', MODULE, 'retranscribe-predecessor-read-failed', {
      taskId: predecessor.task_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { minted: false, reason: 'predecessor-read-failed' };
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
  if (row === undefined) {
    return { minted: false, reason: 'predecessor-vanished' };
  }
  if (row.state !== 'transcribe_failed') {
    // Never mint over a live task — the route qualifies, this is the backstop.
    return { minted: false, reason: `state-${row.state}` };
  }
  if (row.retried_by !== null) {
    return { minted: false, reason: 'already-retried' };
  }
  if (row.request_text.trim().length === 0) {
    // createTask refuses an empty requestText; refuse before touching files.
    return { minted: false, reason: 'empty-request-text' };
  }
  const audioPath = findAudioFileIn(io.filesRoot, predecessor.task_id);
  if (audioPath === undefined) {
    return { minted: false, reason: 'no-audio' };
  }

  let modules: { ledger: MintLedgerModule; bridgeWriter: MintBridgeWriterModule };
  try {
    modules = io.loadModulesFn
      ? await io.loadModulesFn(repoRoot)
      : await defaultLoadMintModules(repoRoot);
  } catch (err) {
    log('warn', MODULE, 'retranscribe-modules-unavailable', {
      taskId: predecessor.task_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { minted: false, reason: 'voice-inbox-dist-unavailable' };
  }

  let successorId: string;
  try {
    db = openLedgerForWrite(io.ledgerPath);
    const created = modules.ledger.createTask(db, predecessor.tenant_id, {
      source: 'voice',
      requestText: row.request_text,
      initialState: 'transcribing',
      conversationId: row.conversation_id,
      retryOf: predecessor.task_id,
      ...(row.surface === 'phone' || row.surface === 'desktop' ? { surface: row.surface } : {}),
    });
    successorId = created.task_id;
  } catch (err) {
    // createTask's retried_by stamp refusing a concurrent winner is the
    // idempotency backstop, not a failure — nothing was written.
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('not an unresolved failure')) {
      return { minted: false, reason: 'already-retried' };
    }
    log('warn', MODULE, 'retranscribe-create-refused', {
      taskId: predecessor.task_id,
      error: message,
    });
    return { minted: false, reason: 'create-refused' };
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }

  // The successor is born `transcribing`; without its recording it would hang
  // in the drain forever, so a failed copy moves it back to transcribe_failed
  // and reports nothing minted (the routes.ts markRetryStorageFailed shape).
  try {
    const destDir = join(io.filesRoot, successorId);
    mkdirSync(destDir, { recursive: true });
    copyFileSync(audioPath, join(destDir, basename(audioPath)));
  } catch (err) {
    log('warn', MODULE, 'retranscribe-audio-copy-failed', {
      taskId: successorId,
      error: err instanceof Error ? err.message : String(err),
    });
    try {
      db = openLedgerForWrite(io.ledgerPath);
      modules.ledger.transitionTask(db, predecessor.tenant_id, successorId, 'transcribe_failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'audio storage failed' },
      });
    } catch (rescueErr) {
      log('warn', MODULE, 'retranscribe-audio-failure-rescue-failed', {
        taskId: successorId,
        error: rescueErr instanceof Error ? rescueErr.message : String(rescueErr),
      });
    } finally {
      try {
        db?.close();
      } catch {
        /* already closed or never opened */
      }
    }
    return { minted: false, reason: 'audio-copy-failed' };
  }

  const topic = io.inboxTopic?.trim() ?? '';
  const split = /^(-?\d+)_(\d+)$/.exec(topic);
  if (split === null) {
    log('warn', MODULE, 'retranscribe-no-inbox-topic', { taskId: successorId });
  } else {
    try {
      await modules.bridgeWriter.appendRouteEntry(io.queuePath, {
        taskId: successorId,
        tenantId: predecessor.tenant_id,
        chatId: Number(split[1]),
        threadId: Number(split[2]),
        text: modules.bridgeWriter.buildInboxRouteMarkerText(successorId),
      });
    } catch (err) {
      log('warn', MODULE, 'retranscribe-queue-append-failed', {
        taskId: successorId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  log('info', MODULE, 'retranscribe-successor-minted', {
    refId: `s-${randomBytes(6).toString('hex')}`,
    predecessorTaskId: predecessor.task_id,
    successorTaskId: successorId,
  });
  return { minted: true, taskId: successorId };
}

/** Wraps a notify so the caller's await resolves at once; the real send
 *  continues detached and its failure is logged, never thrown. */
export function fireAndForgetNotify(inner: typeof notifyUser): typeof notifyUser {
  return (subject, body, opts) => {
    try {
      inner(subject, body, opts).catch((err: unknown) => {
        log('warn', MODULE, 'transcription failure page could not be sent', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err) {
      log('warn', MODULE, 'transcription failure page could not be sent', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return Promise.resolve({ sent: false, suppressed: false } as Awaited<ReturnType<typeof notifyUser>>);
  };
}

export interface VoiceInboxTranscribeDrainOptions {
  nowFn?: () => number;
  scanMinIntervalMs?: number;
  maxConcurrent?: number;
  transcribeTimeoutMs?: number;
  attemptDeadlineMs?: number;
  selectCandidatesFn?: () => TranscribingCandidate[];
  readMarkersFn?: (candidate: TranscribingCandidate) => InfraMarkers;
  transcribeTaskFn?: (candidate: TranscribingCandidate, now: number) => Promise<TranscribeOutcome>;
  /** Test seam: the script runner the default attempt uses for task_transcribe.py
   *  (write-backs and failure classifications) and, through defaultTranscribe,
   *  for transcribe_voice.py. Default defaultRunScript. The WP-6 v2 refusal
   *  capture composes over this runner. */
  runScriptFn?: RunScriptFn;
  /** Test seam + policy hook: mints the retryOf successor when a write-back is
   *  refused with a transcript in hand. Default mintTranscribeSuccessorTask
   *  over the live ledger and config. */
  mintSuccessorFn?: (
    candidate: TranscribingCandidate,
    transcript: string
  ) => Promise<MintTranscribeSuccessorResult>;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  /** Test seam for the DICTATION arm (dictation-bubble WP-2): the ONE
   *  transcription implementation, called exactly as the task arm calls it.
   *  Default composes defaultTranscribe over runScriptFn/transcribeTimeoutMs —
   *  production wiring is unchanged and there is no second transcriber. */
  transcribeFn?: TranscribeFn;
  /** Test seam: the cleanup function for dictation v2 (2026-11-05).
   *  Default cleanupDictationText; tests inject. */
  cleanupFn?: typeof cleanupDictationText;
  /** Test seam: the dictation state dir. Default
   *  `<PA_HOME>/voice-inbox/dictation`, resolved per call. */
  dictationDirFn?: () => string;
  /** Test seam: the dictation claim. Default acquireTranscribeClaim on
   *  `dictation:<id>` (the shared claim family, SPEC §2 D3). */
  dictationClaimFn?: (id: string) => Promise<TranscribeClaim | null>;
}

export interface VoiceInboxTranscribeDrain {
  /** Synchronous; never throws; returns the number of attempts started.
   *  `bypassScanThrottle` (audit-fix wave AF-11): scan now even inside the
   *  scan interval — for a kick that follows new work (the voice-inbox
   *  channel engine's append-driven tick). Every other gate still applies,
   *  and the scan re-arms the interval. */
  kick(opts?: { bypassScanThrottle?: boolean }): number;
  inFlightCount(): number;
}

export function createVoiceInboxTranscribeDrain(opts: VoiceInboxTranscribeDrainOptions = {}): VoiceInboxTranscribeDrain {
  const nowFn = opts.nowFn ?? Date.now;
  const scanMinIntervalMs = opts.scanMinIntervalMs ?? DRAIN_SCAN_MIN_INTERVAL_MS;
  const maxConcurrent = opts.maxConcurrent ?? DRAIN_MAX_CONCURRENT;
  const transcribeTimeoutMs = opts.transcribeTimeoutMs ?? drainTranscribeTimeoutMs();
  const attemptDeadlineMs = opts.attemptDeadlineMs ?? drainAttemptDeadlineMs(transcribeTimeoutMs);
  const selectCandidatesFn = opts.selectCandidatesFn ?? (() => selectTranscribingCandidates(voiceInboxLedgerPath()));
  const readMarkersFn =
    opts.readMarkersFn ?? ((c: TranscribingCandidate) => readInfraFailureMarkers(voiceInboxLedgerPath(), c.tenant_id, c.task_id));
  const setTimeoutFn =
    opts.setTimeoutFn ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimeoutFn = opts.clearTimeoutFn ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const baseRunScript = opts.runScriptFn ?? defaultRunScript;
  // WP-6 v2: task_transcribe.py write-backs that exit non-zero keep their argv
  // transcript here, keyed by task id, and the script-failed outcome branch
  // consumes it. task_transcribe.py is the ONLY script this runner's caller
  // (attemptUnderClaim) points at the write-back shape, and the sidecar never
  // carries transcript text — this capture is the only place the orphaned
  // transcript still exists.
  const refusedWriteBacks = new Map<string, string>();
  const runScriptWithRefusalCapture: RunScriptFn = (script, args, env, timeoutMs) =>
    baseRunScript(script, args, env, timeoutMs).then((result) => {
      if (result.code !== 0 && basename(script) === 'task_transcribe.py') {
        const ti = args.indexOf('--task');
        const ri = args.indexOf('--transcript');
        if (ti >= 0 && ri > ti && ti + 1 < args.length && ri + 1 < args.length) {
          refusedWriteBacks.set(args[ti + 1], args[ri + 1]);
        }
      }
      return result;
    });
  const mintSuccessorFn =
    opts.mintSuccessorFn ??
    (async (c: TranscribingCandidate, transcript: string) => {
      const repoRoot = await repoRootFromModule(__filename);
      return mintTranscribeSuccessorTask(
        c,
        transcript,
        {
          ledgerPath: voiceInboxLedgerPath(),
          queuePath: join(paHome(), 'voice-inbox', ROUTE_QUEUE_FILENAME),
          inboxTopic: readVoiceInboxRoutingFileConfig().inboxTopic,
        },
        repoRoot
      );
    });
  const transcribeTaskFn =
    opts.transcribeTaskFn ??
    (async (c: TranscribingCandidate, now: number): Promise<TranscribeOutcome> => {
      const repoRoot = await repoRootFromModule(__filename);
      return transcribeVoiceInboxTask(
        c,
        {
          caller: 'voice-inbox-transcribe-drain',
          now,
          repoRoot,
          ledgerPath: voiceInboxLedgerPath(),
          infraMaxAttempts: envCount('PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_ATTEMPTS', DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS),
          infraWindowMs: envMs('PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_WINDOW_MS', DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS),
        },
        {
          runScript: runScriptWithRefusalCapture,
          transcribeFn: (audioPath, cloudOrder, env) =>
            defaultTranscribe(audioPath, cloudOrder, env, repoRoot, baseRunScript, transcribeTimeoutMs),
          loadSecretsFn: loadSecrets,
          findAudioFileFn: findAudioFile,
          fileSizeFn: fileSize,
          loadVoiceInboxModules: defaultLoadVoiceInboxModules,
          notifyFn: fireAndForgetNotify(notifyUser),
          claimFn: acquireTranscribeClaim,
        }
      );
    });

  const inFlight = new Map<string, object>();
  const notBefore = new Map<string, number>();
  let lastScanMs: number | undefined;

  function release(taskId: string, token: object, gateMs: number | undefined): boolean {
    if (inFlight.get(taskId) !== token) return false;
    inFlight.delete(taskId);
    if (gateMs === undefined) notBefore.delete(taskId);
    else notBefore.set(taskId, gateMs);
    return true;
  }

  // --- dictation arm (dictation-bubble WP-2, 2026-11-02) ----------------------
  // Additive second queue source. Every piece below is reachable ONLY from the
  // dictation block at the end of kick(); nothing in the task arm above reads
  // it, so the task paths stay byte-identical (the existing drain suite is the
  // guard). Candidates share `inFlight` — and therefore the SAME slot budget —
  // but carry their own retry-gate map so a dictation key can never be pruned
  // by the task arm's live-set reconciliation.
  const transcribeFn: TranscribeFn =
    opts.transcribeFn ??
    (async (audioPath, cloudOrder, env) => {
      const repoRoot = await repoRootFromModule(__filename);
      return defaultTranscribe(audioPath, cloudOrder, env, repoRoot, baseRunScript, transcribeTimeoutMs);
    });
  const dictationDirFn = opts.dictationDirFn ?? dictationRoot;
  const dictationClaimFn =
    opts.dictationClaimFn ?? ((id: string) => acquireTranscribeClaim(`${DICTATION_CLAIM_KEY_PREFIX}${id}`));
  const cleanupFn: typeof cleanupDictationText = opts.cleanupFn ?? cleanupDictationText;
  const dictationNotBefore = new Map<string, number>();

  const dictationKey = (id: string): string => `${DICTATION_CLAIM_KEY_PREFIX}${id}`;

  function releaseDictation(key: string, token: object, gateMs: number | undefined): boolean {
    if (inFlight.get(key) !== token) return false;
    inFlight.delete(key);
    if (gateMs === undefined) dictationNotBefore.delete(key);
    else dictationNotBefore.set(key, gateMs);
    return true;
  }

  type DictationOutcomeKind = 'transcribed' | 'failed' | 'raced' | 'claim-busy';

  /** One dictation attempt: blackboard claim, claim flip (pending →
   *  transcribing), the ONE transcription call, terminal record write, claim
   *  release. Every terminal path writes the RECORD — never the ledger, never
   *  the route queue, never task_transcribe.py. */
  async function attemptDictation(c: PendingDictation, now: number): Promise<{ kind: DictationOutcomeKind }> {
    let claim: TranscribeClaim | null;
    try {
      claim = await dictationClaimFn(c.id);
    } catch (err) {
      log('warn', MODULE, 'dictation claim threw; deferring', {
        dictationId: c.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return { kind: 'claim-busy' };
    }
    if (claim === null) return { kind: 'claim-busy' };
    try {
      const root = dictationDirFn();
      if (!claimDictation(root, c.id, now)) {
        // The state already moved (a concurrent winner, or a terminal record):
        // the claim IS the flip, so a lost flip means nothing to do.
        return { kind: 'raced' };
      }
      try {
        const audioPath = dictationAudioPath(root, c.id, c.audio_ext);
        if (!existsSync(audioPath)) {
          // A record whose clip never landed can never succeed — fail it
          // honestly instead of leaving it pending forever.
          completeDictation(root, c.id, { error: 'the recording file is missing on the server' }, now);
          return { kind: 'failed' };
        }
        const env = { ...process.env, ...(await loadSecrets()) };
        const envelope = await transcribeFn(audioPath, DICTATION_CLOUD_ORDER, env);
        if (!envelope.ok) {
          const code = envelope.error_code ?? 'error';
          completeDictation(
            root,
            c.id,
            { error: envelope.error ?? `transcription failed (${code})` },
            now
          );
          return { kind: 'failed' };
        }
        const text = stripDictationDeliveryPrefix(envelope.text ?? '');
        if (text.length === 0) {
          completeDictation(root, c.id, { error: 'nothing audible in the recording' }, now);
          return { kind: 'failed' };
        }
        // A cleanup failure never loses the transcription: the cleanup pass is
        // an enhancement, not a gate — the RAW text is delivered as-is (the
        // committed-red "drain survives a throwing cleanup and delivers raw").
        let cleaned: DictationCleanupOutcome;
        try {
          cleaned = await cleanupFn(text, { env, targetApp: c.target_app ?? undefined });
        } catch (cleanupErr) {
          log('warn', MODULE, 'dictation cleanup failed; delivering raw text', {
            dictationId: c.id,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
          completeDictation(root, c.id, { text }, now);
          return { kind: 'transcribed' };
        }
        completeDictation(root, c.id, { text: cleaned.deliveredText }, now);
        try {
          writeDictationCleanupNote(root, c.id, text, cleaned.note);
        } catch {
          /* writer never throws anyway */
        }
        log('info', MODULE, 'dictation transcribed', {
          dictationId: c.id,
          chars: cleaned.deliveredText.length,
          engine: envelope.engine,
          cleanup: cleaned.note.decided_by,
        });
        return { kind: 'transcribed' };
      } catch (err) {
        // The record is already `transcribing`; a thrown attempt must not
        // wedge it there (only `pending` records are ever scanned).
        const message = err instanceof Error ? err.message : String(err);
        completeDictation(root, c.id, { error: `transcription failed: ${message}` }, now);
        log('warn', MODULE, 'dictation attempt threw; record failed', {
          dictationId: c.id,
          error: message,
        });
        return { kind: 'failed' };
      }
    } finally {
      try {
        await claim.release();
      } catch {
        /* released by the blackboard's own stale handling */
      }
    }
  }

  function startDictationAttempt(c: PendingDictation, now: number): void {
    const key = dictationKey(c.id);
    const token = {};
    inFlight.set(key, token);
    log('info', MODULE, 'dictation transcription attempt started', { dictationId: c.id });
    const timer = setTimeoutFn(() => {
      if (releaseDictation(key, token, nowFn() + CLAIM_BUSY_RETRY_MS)) {
        log('warn', MODULE, 'dictation attempt passed its deadline; slot freed', {
          dictationId: c.id,
          attemptDeadlineMs,
        });
      }
    }, attemptDeadlineMs);
    let attempt: Promise<{ kind: DictationOutcomeKind }>;
    try {
      attempt = Promise.resolve(attemptDictation(c, now));
    } catch (err) {
      attempt = Promise.reject(err);
    }
    attempt
      .then(
        (outcome) => {
          clearTimeoutFn(timer);
          const at = nowFn();
          switch (outcome?.kind) {
            case 'transcribed':
            case 'failed':
            case 'raced':
              releaseDictation(key, token, undefined);
              break;
            case 'claim-busy':
              releaseDictation(key, token, at + CLAIM_BUSY_RETRY_MS);
              break;
            default:
              releaseDictation(key, token, at + retryBackoffMs(1));
          }
        },
        (err: unknown) => {
          clearTimeoutFn(timer);
          if (releaseDictation(key, token, nowFn() + retryBackoffMs(1))) {
            log('warn', MODULE, 'dictation attempt threw; retrying after backoff', {
              dictationId: c.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      )
      .catch(() => {
        /* never let a bookkeeping error become an unhandled rejection */
      });
  }

  function startAttempt(c: TranscribingCandidate, markers: InfraMarkers, now: number): void {
    refusedWriteBacks.delete(c.task_id); // never consume a stale capture from a prior attempt
    const token = {};
    inFlight.set(c.task_id, token);
    log('info', MODULE, 'transcription attempt started', { taskId: c.task_id, markerCount: markers.count });
    const timer = setTimeoutFn(() => {
      if (release(c.task_id, token, nowFn() + retryBackoffMs(markers.count + 1))) {
        log('warn', MODULE, 'transcription attempt passed its deadline; slot freed', {
          taskId: c.task_id,
          attemptDeadlineMs,
        });
      }
    }, attemptDeadlineMs);
    let attempt: Promise<TranscribeOutcome>;
    try {
      attempt = Promise.resolve(transcribeTaskFn(c, now));
    } catch (err) {
      attempt = Promise.reject(err);
    }
    attempt
      .then(
        (outcome) => {
          clearTimeoutFn(timer);
          const at = nowFn();
          switch (outcome?.kind) {
            case 'transcribed':
            case 'failed-terminal':
            case 'raced':
              release(c.task_id, token, undefined);
              break;
            case 'script-failed': {
              // WP-6 v2: a refusal carrying a captured transcript means the
              // transcription SUCCEEDED but its write-back lost a race (almost
              // always: a concurrent writer moved the row to
              // `transcribe_failed` mid-attempt). The row stays terminal — no
              // state-machine edge is added — but the transcript is not
              // discarded: the retryOf successor enters the normal pipeline
              // and the operator gets their answer. The mint is fire-and-forget
              // and idempotent (createTask's retried_by stamp), so a repeated
              // or concurrent pass can never mint twice. The release gate keeps
              // today's backoff — immaterial for a terminal row, protective if
              // the refusal was a busy-ledger transient on a still-transcribing
              // row (the mint's state guard skips those).
              const refused = refusedWriteBacks.get(c.task_id);
              refusedWriteBacks.delete(c.task_id);
              release(c.task_id, token, at + retryBackoffMs((outcome?.markerCount ?? markers.count) + 1));
              if (refused !== undefined) {
                void mintSuccessorFn(c, refused)
                  .then((r) => {
                    if (!r.minted) {
                      log('info', MODULE, 'transcribe-successor-not-minted', {
                        taskId: c.task_id,
                        reason: r.reason,
                      });
                    }
                  })
                  .catch((err: unknown) => {
                    log('warn', MODULE, 'transcribe-successor-mint-failed', {
                      taskId: c.task_id,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  });
              }
              break;
            }
            case 'infra-marked':
              release(c.task_id, token, at + retryBackoffMs(outcome.markerCount));
              break;
            case 'not-due':
            case 'claim-busy':
              release(c.task_id, token, at + CLAIM_BUSY_RETRY_MS);
              break;
            default: // infra-unwritten, malformed outcome
              release(c.task_id, token, at + retryBackoffMs((outcome?.markerCount ?? markers.count) + 1));
          }
        },
        (err: unknown) => {
          clearTimeoutFn(timer);
          if (release(c.task_id, token, nowFn() + retryBackoffMs(markers.count + 1))) {
            log('warn', MODULE, 'transcription attempt threw; retrying after backoff', {
              taskId: c.task_id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      )
      .catch(() => {
        /* never let a bookkeeping error become an unhandled rejection */
      });
  }

  function kick(opts?: { bypassScanThrottle?: boolean }): number {
    try {
      const now = nowFn();
      if (opts?.bypassScanThrottle !== true && lastScanMs !== undefined && now - lastScanMs < scanMinIntervalMs) return 0;
      lastScanMs = now;
      if (inFlight.size >= maxConcurrent) return 0;
      const candidates = selectCandidatesFn();
      const live = new Set(candidates.map((c) => c.task_id));
      for (const id of [...notBefore.keys()]) {
        if (!live.has(id) && !inFlight.has(id)) notBefore.delete(id);
      }
      const maxAttempts = envCount('PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_ATTEMPTS', DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS);
      const windowMs = envMs('PA_VOICE_INBOX_FALLBACK_TRANSCRIBE_INFRA_WINDOW_MS', DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS);
      let started = 0;
      for (const c of candidates) {
        if (inFlight.size >= maxConcurrent) break;
        if (inFlight.has(c.task_id)) continue;
        const gate = notBefore.get(c.task_id);
        if (gate !== undefined && now < gate) continue;
        let markers: InfraMarkers;
        try {
          markers = readMarkersFn(c);
        } catch {
          continue;
        }
        if (!infraBoundReached(markers, c.created_at, now, maxAttempts, windowMs) && !transcribeAttemptDue(markers, now)) {
          continue;
        }
        startAttempt(c, markers, now);
        started += 1;
      }

      // Dictation arm (WP-2, 2026-11-02): the additive second queue source.
      // Runs AFTER the task scan and shares the same slot budget — dictation
      // never preempts a task attempt, it only fills slots the task arm left
      // free this tick.
      if (inFlight.size < maxConcurrent) {
        let dictations: PendingDictation[] = [];
        try {
          dictations = scanPendingDictations(dictationDirFn(), DRAIN_CANDIDATE_LIMIT);
        } catch (err) {
          log('warn', MODULE, 'dictation scan failed; the next scan retries', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        const liveDictations = new Set(dictations.map((d) => dictationKey(d.id)));
        for (const key of [...dictationNotBefore.keys()]) {
          if (!liveDictations.has(key) && !inFlight.has(key)) dictationNotBefore.delete(key);
        }
        for (const d of dictations) {
          if (inFlight.size >= maxConcurrent) break;
          const key = dictationKey(d.id);
          if (inFlight.has(key)) continue;
          const gate = dictationNotBefore.get(key);
          if (gate !== undefined && now < gate) continue;
          startDictationAttempt(d, now);
          started += 1;
        }
      }
      return started;
    } catch (err) {
      log('warn', MODULE, 'transcription drain scan failed; the next scan retries', {
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  return {
    kick,
    inFlightCount: () => inFlight.size,
  };
}
