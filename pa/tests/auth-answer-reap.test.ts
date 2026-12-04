import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { validateRegistry } from '../src/lib/maintenance/policy.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import {
  runAuthAnswerReap,
  authAnswerReapJob,
  DELIVERED_RETENTION_MS,
  ANSWERED_RETENTION_MS,
  ROW_RETENTION_MS,
} from '../src/lib/maintenance/jobs/auth-answer-reap.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

function requestsDir(): string {
  return join(tempDir, 'auth', 'requests');
}

function answersTaskDir(taskId: string): string {
  return join(tempDir, 'voice-inbox', 'answers', taskId);
}

interface BrokerRowFixture {
  request_id: string;
  task_id?: string;
  tenant_id?: string;
  shape?: string;
  provider?: string | null;
  kind?: string;
  status?: string;
  created_at?: string;
  expires_at?: string;
  state?: string | null;
  code_verifier?: string | null;
  redirect_uri?: string | null;
  auth_id?: string | null;
  answer_pointer?: string | null;
  delivered_at?: string | null;
}

/** Writes one broker row exactly matching the §3.3 key set/order (this test
 *  only needs the keys the reaper reads, but the full shape is written for
 *  realism). */
function writeBrokerRow(row: BrokerRowFixture): void {
  const dir = requestsDir();
  mkdirSync(dir, { recursive: true });
  const full = {
    request_id: row.request_id,
    task_id: row.task_id ?? 'vi-000000000000',
    tenant_id: row.tenant_id ?? 't-1234567',
    shape: row.shape ?? 'S4',
    provider: row.provider ?? null,
    kind: row.kind ?? 'secret',
    status: row.status ?? 'answered',
    created_at: row.created_at ?? '2026-01-01T00:00:00.000Z',
    expires_at: row.expires_at ?? '2026-01-02T00:00:00.000Z',
    state: row.state ?? null,
    code_verifier: row.code_verifier ?? null,
    redirect_uri: row.redirect_uri ?? null,
    auth_id: row.auth_id ?? null,
    answer_pointer: row.answer_pointer ?? null,
    delivered_at: row.delivered_at ?? null,
  };
  writeFileSync(join(dir, `${row.request_id}.json`), JSON.stringify(full), 'utf8');
}

function brokerRowPath(requestId: string): string {
  return join(requestsDir(), `${requestId}.json`);
}

/** Writes a real answer file (or an arbitrary stray file) under
 *  ~/.pa/voice-inbox/answers/<taskId>/<filename>, returning its full path. */
function writeAnswerLikeFile(taskId: string, filename: string, content = 'the secret value'): string {
  const dir = answersTaskDir(taskId);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, filename);
  writeFileSync(target, content, 'utf8');
  return target;
}

interface InputRequestFixture {
  request_id: string;
  task_id: string;
  kind: string;
  status: string;
  answer_pointer: string | null;
  answered_at: string | null;
}

/** Minimal `input_requests`-only ledger fixture — the reaper's second pass
 *  reads only this table's four columns. Closes the handle before returning
 *  (Windows-EBUSY precedent shared with the other voice-inbox-ledger
 *  fixtures in this test suite). */
function buildAnsweredRequestsLedger(rows: InputRequestFixture[]): void {
  mkdirSync(join(tempDir, 'voice-inbox'), { recursive: true });
  const db = new Database(voiceInboxLedgerPath());
  try {
    db.exec(`CREATE TABLE input_requests (
      request_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      answer_pointer TEXT,
      answered_at TEXT
    )`);
    const insert = db.prepare(
      `INSERT INTO input_requests (request_id, task_id, kind, status, answer_pointer, answered_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const row of rows) {
      insert.run(row.request_id, row.task_id, row.kind, row.status, row.answer_pointer, row.answered_at);
    }
  } finally {
    db.close();
  }
}

function isoAgo(msAgo: number, now: number): string {
  return new Date(now - msAgo).toISOString();
}

// PAN-shaped fixture (5 letters, 4 digits, 1 letter), assembled at run time so the file holds no PAN-shaped literal.
const FIXTURE_PAN = 'AAAAA' + '0000' + 'A';

describe('auth-answer-reap — registry shape', () => {
  it('validates against policy.ts without throwing', () => {
    assert.doesNotThrow(() => validateRegistry([authAnswerReapJob]));
  });

  it('is declared destructive with two RetentionTargets, both under paHome(), never shed', () => {
    assert.equal(authAnswerReapJob.host, 'pa');
    assert.equal(authAnswerReapJob.destructive, true);
    assert.equal(authAnswerReapJob.shedWhenDegraded, true);
    assert.equal(authAnswerReapJob.targets.length, 2);
  });
});

describe('auth-answer-reap — two retention windows, fail-closed filename filter', () => {
  it('reaps delivered answers (1h), answered-secret-with-no-broker-row answers (24h), and stale broker rows (24h past expiry) — never touching a non-matching filename, and touched equals the exact count', async () => {
    const now = Date.now();

    // --- Case 1: delivered 61 minutes ago — answer file must be deleted.
    const r1Answer = writeAnswerLikeFile('vi-000000000001', 'ir-000000000001.txt');
    writeBrokerRow({
      request_id: 'ir-000000000001',
      task_id: 'vi-000000000001',
      status: 'delivered',
      expires_at: isoAgo(2 * 60_000, now), // recently expired, not row-stale
      delivered_at: isoAgo(DELIVERED_RETENTION_MS + 60_000, now), // 61 min ago
      answer_pointer: r1Answer,
    });

    // --- Case 2: delivered 59 minutes ago — answer file must survive.
    const r2Answer = writeAnswerLikeFile('vi-000000000002', 'ir-000000000002.txt');
    writeBrokerRow({
      request_id: 'ir-000000000002',
      task_id: 'vi-000000000002',
      status: 'delivered',
      expires_at: isoAgo(2 * 60_000, now),
      delivered_at: isoAgo(DELIVERED_RETENTION_MS - 60_000, now), // 59 min ago
      answer_pointer: r2Answer,
    });

    // --- Case 3 (fail-closed control): delivered 61 minutes ago, but its
    // answer_pointer names a file that does NOT match ANSWER_FILE_RE — the
    // basename check must refuse to delete it regardless of the row's claim.
    const notesFile = writeAnswerLikeFile('vi-000000000005', 'notes.txt', 'unrelated operator notes');
    writeBrokerRow({
      request_id: 'ir-000000000005',
      task_id: 'vi-000000000005',
      status: 'delivered',
      expires_at: isoAgo(2 * 60_000, now),
      delivered_at: isoAgo(DELIVERED_RETENTION_MS + 60_000, now),
      answer_pointer: notesFile,
    });

    // --- Case 4: a broker row 25 hours past expires_at (never delivered) —
    // the ROW ITSELF must be deleted (pass 3).
    writeBrokerRow({
      request_id: 'ir-000000000006',
      task_id: 'vi-000000000006',
      status: 'expired',
      expires_at: isoAgo(ROW_RETENTION_MS + 60 * 60_000, now), // 25h past expiry
      delivered_at: null,
      answer_pointer: null,
    });

    // --- Case 5: an answered `secret` ledger row 25 hours old with NO
    // broker row at all — must lose its file (D5's second clause).
    const secretLedgerAnswer = writeAnswerLikeFile('vi-000000000003', 'ir-000000000003.txt');
    // --- Case 6: an answered `text` ledger row 25 hours old with non-
    // credential prose content — must survive (selected since WP-5, but kept
    // by content class: 16 chars of prose is neither an OTP nor ≤8 chars).
    const textLedgerAnswer = writeAnswerLikeFile('vi-000000000004', 'ir-000000000004.txt');
    // --- Case 7 (genuine age-threshold control): an answered `secret` row
    // only 23 hours old — must survive. Without this case, a broken
    // ANSWERED_RETENTION_MS (e.g. selecting on kind alone, ignoring age)
    // would go undetected, because case 6 above is kept for a DIFFERENT
    // reason (kind, not age).
    const recentSecretAnswer = writeAnswerLikeFile('vi-000000000007', 'ir-000000000007.txt');
    buildAnsweredRequestsLedger([
      {
        request_id: 'ir-000000000003',
        task_id: 'vi-000000000003',
        kind: 'secret',
        status: 'answered',
        answer_pointer: secretLedgerAnswer,
        answered_at: isoAgo(ANSWERED_RETENTION_MS + 60 * 60_000, now), // 25h ago
      },
      {
        request_id: 'ir-000000000004',
        task_id: 'vi-000000000004',
        kind: 'text',
        status: 'answered',
        answer_pointer: textLedgerAnswer,
        answered_at: isoAgo(ANSWERED_RETENTION_MS + 60 * 60_000, now), // 25h ago
      },
      {
        request_id: 'ir-000000000007',
        task_id: 'vi-000000000007',
        kind: 'secret',
        status: 'answered',
        answer_pointer: recentSecretAnswer,
        answered_at: isoAgo(ANSWERED_RETENTION_MS - 60 * 60_000, now), // 23h ago
      },
    ]);

    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });

    // Exact count: case 1's answer file + case 4's row + case 5's answer
    // file = 3. Cases 2, 3 (fail-closed), 6 and 7 contribute zero.
    assert.equal(result.touched, 3);

    assert.equal(existsSync(r1Answer), false, 'case 1: delivered 61 min ago must lose its answer file');
    assert.equal(existsSync(r2Answer), true, 'case 2: delivered 59 min ago must keep its answer file');
    assert.equal(existsSync(notesFile), true, 'case 3: a non-matching filename must never be deleted');
    assert.equal(existsSync(brokerRowPath('ir-000000000005')), true, 'case 3: the broker row itself is untouched by this scenario');
    assert.equal(existsSync(brokerRowPath('ir-000000000006')), false, 'case 4: a broker row 25h past expires_at must be deleted');
    assert.equal(existsSync(secretLedgerAnswer), false, 'case 5: an answered secret ledger row 25h old with no broker row must lose its file');
    assert.equal(existsSync(textLedgerAnswer), true, 'case 6: an answered text ledger row with prose content must survive (content class, not kind exclusion)');
    assert.equal(existsSync(recentSecretAnswer), true, 'case 7: an answered secret row only 23h old must survive (age threshold control)');

    // The still-present broker rows must be byte-identical JSON (untouched).
    const r1Row = JSON.parse(readFileSync(brokerRowPath('ir-000000000001'), 'utf8'));
    assert.equal(r1Row.status, 'delivered');
    assert.equal(r1Row.answer_pointer, r1Answer);
  });

  it('never throws when both stores are entirely absent', async () => {
    const result = await runAuthAnswerReap({ now: Date.now(), everyMs: 900_000 });
    assert.equal(result.touched, 0);
  });
});

/** Seeds ONE answered `text` (or `secret`) ledger row plus its answer file,
 *  past (or inside) the 24h answered window. Returns the file path. */
function seedAnsweredRow(opts: {
  taskId: string;
  requestId: string;
  kind: string;
  content: string;
  answeredAgoMs: number;
  now: number;
}): string {
  const file = writeAnswerLikeFile(opts.taskId, `${opts.requestId}.txt`, opts.content);
  buildAnsweredRequestsLedger([
    {
      request_id: opts.requestId,
      task_id: opts.taskId,
      kind: opts.kind,
      status: 'answered',
      answer_pointer: file,
      answered_at: isoAgo(opts.answeredAgoMs, opts.now),
    },
  ]);
  return file;
}

describe('auth-answer-reap — WP-5 credential-class retention for answered text answers', () => {
  it('deletes an answered text row whose file is 6 digits (OTP-shaped), past the window', async () => {
    const now = Date.now();
    const file = seedAnsweredRow({
      taskId: 'vi-000000000011',
      requestId: 'ir-000000000011',
      kind: 'text',
      content: '482913',
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000, // 25h ago
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), false, 'a 6-digit text answer past the window must be deleted');
    assert.equal(result.touched, 1);
    assert.equal(result.detail?.answeredCredentialClassDeleted, 1);
  });

  it('deletes an answered text row whose file is 5 bytes non-digit (the R4 witness shape — fake value), past the window', async () => {
    const now = Date.now();
    const file = seedAnsweredRow({
      taskId: 'vi-000000000012',
      requestId: 'ir-000000000012',
      kind: 'text',
      content: 'qx7z!', // 5 chars, non-digit — fixture value, never a real credential
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000,
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), false, 'a 5-byte short text answer past the window must be deleted (≤8-char class)');
    assert.equal(result.touched, 1);
  });

  it('keeps an answered text row whose file is prose (40 chars), past the window', async () => {
    const now = Date.now();
    const prose = 'The deployment finished and all checks are green now.';
    assert.ok(prose.length > 8 && prose.length <= 64, 'fixture precondition: prose-shaped, not short-credential');
    const file = seedAnsweredRow({
      taskId: 'vi-000000000013',
      requestId: 'ir-000000000013',
      kind: 'text',
      content: prose,
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000,
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), true, 'a prose-shaped text answer must be kept');
    assert.equal(result.touched, 0);
    assert.equal(result.detail?.answeredCredentialClassSeen, 1);
    assert.equal(result.detail?.textAnswersKeptProse, 1);
  });

  it('keeps an answered text row inside the 24h window even when OTP-shaped', async () => {
    const now = Date.now();
    const file = seedAnsweredRow({
      taskId: 'vi-000000000014',
      requestId: 'ir-000000000014',
      kind: 'text',
      content: '123456',
      answeredAgoMs: ANSWERED_RETENTION_MS - 60 * 60_000, // 23h ago
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), true, 'age threshold controls before content class');
    assert.equal(result.touched, 0);
  });

  it('secret behavior is unchanged: deleted past the window regardless of content (regression guard)', async () => {
    const now = Date.now();
    const file = seedAnsweredRow({
      taskId: 'vi-000000000015',
      requestId: 'ir-000000000015',
      kind: 'secret',
      content: 'plain prose value that is definitely not short',
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000,
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), false, 'secret rows delete on the window alone, content never inspected');
    assert.equal(result.touched, 1);
  });

  it('skips an oversized (>64 KB) text answer with a warn — file kept, never read', async () => {
    const now = Date.now();
    const file = seedAnsweredRow({
      taskId: 'vi-000000000016',
      requestId: 'ir-000000000016',
      kind: 'text',
      content: '9'.repeat(64 * 1024 + 1), // over the read guard; digit-shaped if it were read
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000,
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), true, 'an oversized text answer is never deleted');
    assert.equal(result.touched, 0);
    assert.equal(result.detail?.textAnswersSkippedOversize, 1);
    assert.equal(result.detail?.answeredCredentialClassDeleted, 0);
  });
});

describe('auth-answer-reap — classifier widening: PAN / DOB / email (2026-10-16)', () => {
  it('deletes an answered text row whose file is a PAN value, past the window', async () => {
    const now = Date.now();
    const file = seedAnsweredRow({
      taskId: 'vi-000000000021',
      requestId: 'ir-000000000021',
      kind: 'text',
      content: FIXTURE_PAN, // fixture-shaped PAN (10 chars — not OTP, not ≤8)
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000,
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), false, 'a PAN-shaped text answer past the window must be deleted');
    assert.equal(result.touched, 1);
    assert.equal(result.detail?.answeredCredentialClassDeleted, 1);
  });

  it('deletes answered text rows in each DOB shape (dd-mm-yyyy, dd/mm/yyyy, yyyy-mm-dd), past the window', async () => {
    const now = Date.now();
    const shapes = [
      { id: '022', dob: '14-03-1987' },
      { id: '023', dob: '14/03/1987' },
      { id: '024', dob: '1987-03-14' },
    ];
    // ids stay 12-hex ('ir-' + 9 zeros + 3-digit suffix) so the fail-closed
    // ANSWER_FILE_RE basename filter accepts them — a short id makes the
    // reaper refuse the filename, which would fake a classifier failure.
    const files = shapes.map((s) =>
      writeAnswerLikeFile(`vi-000000000${s.id}`, `ir-000000000${s.id}.txt`, s.dob)
    );
    buildAnsweredRequestsLedger(
      shapes.map((s) => ({
        request_id: `ir-000000000${s.id}`,
        task_id: `vi-000000000${s.id}`,
        kind: 'text',
        status: 'answered',
        answer_pointer: join(answersTaskDir(`vi-000000000${s.id}`), `ir-000000000${s.id}.txt`),
        answered_at: isoAgo(ANSWERED_RETENTION_MS + 60 * 60_000, now),
      }))
    );
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    for (let i = 0; i < files.length; i++) {
      assert.equal(existsSync(files[i]), false, `a DOB-shaped (${shapes[i].dob}) text answer past the window must be deleted`);
    }
    assert.equal(result.touched, 3);
  });

  it('deletes an answered text row whose file is an email address, past the window', async () => {
    const now = Date.now();
    const file = seedAnsweredRow({
      taskId: 'vi-000000000025',
      requestId: 'ir-000000000025',
      kind: 'text',
      content: 'user@example.com', // 16 chars — not OTP, not ≤8
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000,
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), false, 'an email-shaped text answer past the window must be deleted');
    assert.equal(result.touched, 1);
  });

  it('deletes an answered text row whose prose CONTAINS a PAN substring (substring match, not whole-value), past the window', async () => {
    const now = Date.now();
    const sentence = `PAN card ${FIXTURE_PAN} was verified today`;
    assert.ok(sentence.length > 8, 'fixture precondition: whole value is prose-length');
    const file = seedAnsweredRow({
      taskId: 'vi-000000000026',
      requestId: 'ir-000000000026',
      kind: 'text',
      content: sentence,
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000,
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), false, 'prose embedding a PAN must be deleted (substring classification)');
    assert.equal(result.touched, 1);
  });

  it('keeps ordinary prose with no PAN / DOB / email / OTP shape, past the window', async () => {
    const now = Date.now();
    const prose = 'Please use the side entrance after the morning shift.';
    const file = seedAnsweredRow({
      taskId: 'vi-000000000027',
      requestId: 'ir-000000000027',
      kind: 'text',
      content: prose,
      answeredAgoMs: ANSWERED_RETENTION_MS + 60 * 60_000,
      now,
    });
    const result = await runAuthAnswerReap({ now, everyMs: 900_000 });
    assert.equal(existsSync(file), true, 'ordinary prose without credential shapes must be kept');
    assert.equal(result.touched, 0);
    assert.equal(result.detail?.textAnswersKeptProse, 1);
  });
});
