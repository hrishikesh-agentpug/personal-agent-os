/**
 * Reaps operator-typed secret answer values on two independent retention
 * windows, plus the broker's own short-lived request rows (auth broker
 * Phase A, D5, 2026-09-10).
 *
 * An operator-typed secret answer (S3/S4, and worker-created `secret`
 * widgets more generally) is written in plaintext to
 * `~/.pa/voice-inbox/answers/<task_id>/<request_id>.txt` and had no
 * retention job at all until this one (auth-broker survey, 2026-09-10;
 * confirmed by the same day's refutation pass, claim 11). Two scopes:
 *
 *  1. Broker-known answers: the broker's own row under
 *     `~/.pa/auth/requests/<request_id>.json` stamps `delivered_at` when
 *     `answerAndResume` or `pa auth wait` delivers the value — that answer
 *     file is deleted 1 hour later.
 *  2. Worker-created credential-class asks with no broker row: selected off
 *     the ledger's `answered_at` for `kind IN ('secret', 'text')` requests,
 *     24 hours later — this is the gap the broker's own store can never see
 *     (D5's second clause). Secret answers delete on the window alone; text
 *     answers are classified from their file content at reap time (WP-5,
 *     2026-10-15; widened 2026-10-16): credential-shaped (an OTP of 3–12
 *     digits, a value of ≤8 chars, an Indian PAN, a DOB in dd-mm-yyyy /
 *     dd/mm/yyyy / yyyy-mm-dd shape, or an email address — the PAN/DOB/
 *     email classes match anywhere in the content, so a sentence embedding
 *     one still deletes) deletes with the window, prose-shaped text
 *     survives it.
 *
 * A third, independent pass deletes the broker request rows themselves
 * (`~/.pa/auth/requests/*.json`) once they are 24 hours past `expires_at` or
 * `delivered_at` — short-lived handoff state, not an audit trail.
 *
 * Every deletion is fail-closed on the FILENAME, never on the row's own
 * claim about the path: a broker/ledger row's `answer_pointer` is only ever
 * unlinked when its basename matches `ANSWER_FILE_RE`, and a broker row file
 * is only ever unlinked when its own basename matches the second
 * RetentionTarget's pattern. A stray unrelated file in either directory
 * (e.g. `notes.txt`) is never touched, regardless of what any row claims.
 * Never throws: a per-item failure (unreadable row, vanished file, EPERM)
 * logs a warn and the pass continues.
 */

import { basename, join } from 'node:path';
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { paHome } from '../../../paths.js';
import { log } from '../../log.js';
import { voiceInboxAnsweredCredentialClassRequests } from '../../voice-inbox-ledger.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'auth-answer-reap';

export const DELIVERED_RETENTION_MS = 60 * 60 * 1000;
export const ANSWERED_RETENTION_MS = 24 * 60 * 60 * 1000;
export const ROW_RETENTION_MS = 24 * 60 * 60 * 1000;
export const JOB_EVERY_MS = 15 * 60 * 1000;

/** Answer files live at `~/.pa/voice-inbox/answers/<task_id>/<request_id>.txt`
 *  (`routes.ts`'s `answerHandler` / `answer-resume.ts`'s value path) — this
 *  is the fail-closed basename filter, never a top-level mtime scan. */
export const ANSWER_FILE_RE = /^ir-[0-9a-f]{12}\.txt$/;

/** Broker request rows live at `~/.pa/auth/requests/<request_id>.json`
 *  (§3.3) — same fail-closed basename discipline as ANSWER_FILE_RE. */
export const BROKER_ROW_FILE_RE = /^ir-[0-9a-f]{12}\.json$/;

/** Text answer files larger than this are skipped unread (WP-5, 2026-10-15):
 *  classification never needs more than a short credential value, and a
 *  huge file must never be pulled into memory (or near a log line). */
export const CREDENTIAL_TEXT_MAX_BYTES = 64 * 1024;

/** OTP-shaped: 3–12 digits (WP-5 content class). */
const OTP_DIGITS_RE = /^[0-9]{3,12}$/;

/** Indian PAN: 5 letters, 4 digits, 1 letter (classifier widening,
 *  2026-10-16). Word-bounded so it only fires on a real value inside
 *  longer text, never on an embedded fragment of a longer token. */
const PAN_RE = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/;

/** Date-of-birth shapes: dd-mm-yyyy, dd/mm/yyyy, yyyy-mm-dd (classifier
 *  widening, 2026-10-16). Word-bounded on both ends. */
const DOB_RE = /\b(?:[0-9]{2}[-/][0-9]{2}[-/][0-9]{4}|[0-9]{4}-[0-9]{2}-[0-9]{2})\b/;

/** Email address (classifier widening, 2026-10-16). Matched anywhere in
 *  the content — an email inside a sentence is still credential material. */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/** Credential-shaped text answer (WP-5, widened 2026-10-16): an OTP (3–12
 *  digits), a short value of at most 8 characters, a PAN, a DOB, or an
 *  email — the PAN/DOB/email classes match ANYWHERE in the content
 *  (substring), so a sentence embedding a credential still deletes.
 *  Trade-off, accepted: a short plain answer ("blue", "42") is purged 24h
 *  after answering — answers/ is a handoff cache (the ledger stores
 *  pointers, never values) and secret-class answers already accept exactly
 *  this window. */
function isCredentialShapedText(content: string): boolean {
  const trimmed = content.trim();
  return (
    OTP_DIGITS_RE.test(trimmed) ||
    trimmed.length <= 8 ||
    PAN_RE.test(trimmed) ||
    DOB_RE.test(trimmed) ||
    EMAIL_RE.test(trimmed)
  );
}

/**
 * Pass-2 text-arm deletion (WP-5): reads `pointer` ONLY after the same
 * fail-closed ANSWER_FILE_RE basename check pass 1/2 use, skips unread over
 * CREDENTIAL_TEXT_MAX_BYTES, and unlinks it only when the content is
 * credential-shaped. NEVER logs file contents — outcomes are counts.
 */
function deleteTextAnswerIfCredentialShaped(
  pointer: string | null | undefined
): 'no-pointer' | 'name-mismatch' | 'missing' | 'skipped-oversize' | 'kept-prose' | 'deleted' {
  if (!pointer) return 'no-pointer';
  if (!ANSWER_FILE_RE.test(basename(pointer))) return 'name-mismatch';
  let stat: import('node:fs').Stats;
  try {
    stat = statSync(pointer);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    log('warn', MODULE, 'failed to stat text answer file', {
      pointer,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'missing';
  }
  if (stat.size > CREDENTIAL_TEXT_MAX_BYTES) {
    log('warn', MODULE, 'skipping oversized text answer file (never read)', {
      pointer,
      sizeBytes: stat.size,
      maxBytes: CREDENTIAL_TEXT_MAX_BYTES,
    });
    return 'skipped-oversize';
  }
  let content: string;
  try {
    content = readFileSync(pointer, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    log('warn', MODULE, 'failed to read text answer file', {
      pointer,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'kept-prose';
  }
  if (!isCredentialShapedText(content)) return 'kept-prose';
  try {
    unlinkSync(pointer);
    return 'deleted';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    log('warn', MODULE, 'failed to delete credential-shaped text answer file', {
      pointer,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'kept-prose';
  }
}

function requestsDir(): string {
  return join(paHome(), 'auth', 'requests');
}

interface BrokerRow {
  request_id: string;
  task_id: string;
  tenant_id: string;
  shape: string;
  provider: string | null;
  kind: string;
  status: string;
  created_at: string;
  expires_at: string;
  state: string | null;
  code_verifier: string | null;
  redirect_uri: string | null;
  auth_id: string | null;
  answer_pointer: string | null;
  delivered_at: string | null;
}

interface BrokerRowFile {
  file: string;
  row: BrokerRow;
}

/** Every broker row whose filename matches BROKER_ROW_FILE_RE, parsed.
 *  Fail-open: a missing directory returns []; an unreadable/unparseable
 *  individual row is skipped with a warn, never aborting the whole read. */
function readBrokerRows(): BrokerRowFile[] {
  const dir = requestsDir();
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const rows: BrokerRowFile[] = [];
  for (const file of files) {
    if (!BROKER_ROW_FILE_RE.test(file)) continue;
    const full = join(dir, file);
    try {
      const row = JSON.parse(readFileSync(full, 'utf8')) as BrokerRow;
      rows.push({ file: full, row });
    } catch (err) {
      log('warn', MODULE, 'skipping unreadable broker row', {
        file: full,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return rows;
}

/**
 * Deletes `pointer` iff it is non-null AND its basename matches
 * ANSWER_FILE_RE — the fail-closed check that protects a stray file (e.g.
 * `notes.txt`) sitting in the same per-task answers directory even when a
 * row's own `answer_pointer` field claims otherwise. Never throws: ENOENT is
 * normal and silent (already reaped, or never written); any other error is
 * logged at 'warn' and treated as "not deleted".
 */
function deleteAnswerFileIfMatching(pointer: string | null | undefined, reason: string): boolean {
  if (!pointer) return false;
  if (!ANSWER_FILE_RE.test(basename(pointer))) return false;
  try {
    unlinkSync(pointer);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    log('warn', MODULE, 'failed to delete answer file', {
      pointer,
      reason,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function runAuthAnswerReap(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
  const now = ctx.now;
  let touched = 0;

  // Pass 1: broker rows whose delivered_at is past DELIVERED_RETENTION_MS.
  const brokerRows = readBrokerRows();
  let deliveredDeleted = 0;
  for (const { row } of brokerRows) {
    if (!row.delivered_at) continue;
    const deliveredMs = Date.parse(row.delivered_at);
    if (!Number.isFinite(deliveredMs)) continue;
    if (now - deliveredMs < DELIVERED_RETENTION_MS) continue;
    if (deleteAnswerFileIfMatching(row.answer_pointer, 'delivered-retention')) {
      touched += 1;
      deliveredDeleted += 1;
    }
  }

  // Pass 2: answered credential-class ledger rows with no broker row (D5's
  // second clause, widened to text answers by WP-5 2026-10-15) —
  // voiceInboxAnsweredCredentialClassRequests is itself fail-open to [].
  // Secret rows delete on the window alone; text rows are classified from
  // their file content (credential-shaped ⇒ delete, prose ⇒ keep) and the
  // file is never read past CREDENTIAL_TEXT_MAX_BYTES nor logged.
  const answeredCutoff = new Date(now - ANSWERED_RETENTION_MS).toISOString();
  const answeredCredentialClass = voiceInboxAnsweredCredentialClassRequests(answeredCutoff);
  let answeredDeleted = 0;
  let textKeptProse = 0;
  let textSkippedOversize = 0;
  for (const row of answeredCredentialClass) {
    if (row.kind === 'text') {
      const outcome = deleteTextAnswerIfCredentialShaped(row.answer_pointer);
      if (outcome === 'deleted') {
        touched += 1;
        answeredDeleted += 1;
      } else if (outcome === 'kept-prose') {
        textKeptProse += 1;
      } else if (outcome === 'skipped-oversize') {
        textSkippedOversize += 1;
      }
    } else if (deleteAnswerFileIfMatching(row.answer_pointer, 'answered-retention')) {
      touched += 1;
      answeredDeleted += 1;
    }
  }

  // Pass 3: the broker rows themselves, past ROW_RETENTION_MS by either
  // expires_at or delivered_at — short-lived handoff state, not an audit
  // trail (D2/D5).
  let rowsDeleted = 0;
  for (const { file, row } of brokerRows) {
    const expiresMs = Date.parse(row.expires_at);
    const deliveredMs = row.delivered_at ? Date.parse(row.delivered_at) : NaN;
    const expiresStale = Number.isFinite(expiresMs) && now - expiresMs >= ROW_RETENTION_MS;
    const deliveredStale = Number.isFinite(deliveredMs) && now - deliveredMs >= ROW_RETENTION_MS;
    if (!expiresStale && !deliveredStale) continue;
    try {
      unlinkSync(file);
      touched += 1;
      rowsDeleted += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        log('warn', MODULE, 'failed to delete broker row', {
          file,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    touched,
    detail: {
      brokerRowsSeen: brokerRows.length,
      deliveredAnswersDeleted: deliveredDeleted,
      answeredCredentialClassSeen: answeredCredentialClass.length,
      answeredCredentialClassDeleted: answeredDeleted,
      textAnswersKeptProse: textKeptProse,
      textAnswersSkippedOversize: textSkippedOversize,
      brokerRowsDeleted: rowsDeleted,
    },
  };
}

export const authAnswerReapJob: MaintenanceJob = {
  name: 'auth-answer-reap',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description:
    'Reaps operator-typed credential-class answer values on two retention windows — the broker store\'s ' +
    'own delivered_at (1h, ~/.pa/auth/requests/) and the ledger\'s answered_at for secret and text ' +
    'requests with no broker row (24h, covering worker-created widgets; secret answers delete on the ' +
    'window, text answers only when credential-shaped — an OTP of 3-12 digits, a value of at most 8 ' +
    'chars, an Indian PAN, a DOB, or an email address, matched anywhere in the content, never logged) ' +
    '— plus broker request rows themselves 24h past expires_at or ' +
    'delivered_at. Fail-closed filename match on both the answer files and the broker rows; never ' +
    'touches anything else.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => join(paHome(), 'voice-inbox', 'answers'),
      match: ANSWER_FILE_RE,
      maxAgeMs: ANSWERED_RETENTION_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        "Submitted secret answers sat plaintext with no retention job (auth-broker survey, 2026-09-10; confirmed by the same day's refutation pass, claim 11).",
      note: 'Files live one directory deeper, under answers/<task_id>/; selection is driven by the broker request store and the ledger\'s answered_at (secret + text kinds), not by top-level mtime. Text answers delete only when credential-shaped (OTP, ≤8 chars, PAN, DOB, or email — classified at reap time, matched anywhere in the content); secret answers delete on the window alone.',
    },
    {
      resolve: () => join(paHome(), 'auth', 'requests'),
      match: BROKER_ROW_FILE_RE,
      maxAgeMs: ROW_RETENTION_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence: 'Broker request rows are short-lived handoff state minted by pa auth request (auth broker Phase A, 2026-09-10).',
    },
  ],
  async run(ctx) {
    return runAuthAnswerReap(ctx);
  },
};
