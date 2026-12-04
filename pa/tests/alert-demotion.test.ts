import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { createHash } from 'crypto';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

// ---------------------------------------------------------------------------
// Fix C (operator directive 2026-11-17, card-noise wave): background-run
// machinery and machine-internal system-health families are demoted to
// log-only at the notifyUser seam. The census (lib/alert-census.ts) reads the
// notify 'attempting'/'result' rows, so the family must STILL be recorded —
// only the page/card leg disappears.
// ---------------------------------------------------------------------------

const DEMOTED_SUBJECTS: Array<[string, string]> = [
  ['lane silent — incomplete wave', 'Lane silent · 60+ min with wave incomplete'],
  ['lane silent — hung run variant', 'Lane silent · run log stale 15+ min (hung run)'],
  ['bg-orphan', 'bg-orphan: 3 orphaned descendant(s) of agy'],
  ['catchup budget exceeded', 'Skill still running past its catchup budget: commit'],
  ['worker exit', 'Worker exited with code 1: agy'],
  ['skill report unreliable (lock lost)', 'Skill report unreliable (lock lost)'],
  ['skill skipped (lock busy)', 'Skill skipped (lock busy): update-brain'],
  ['maintenance job failed — clobber-sentinel', 'Maintenance job failed: clobber-sentinel'],
  ['maintenance job failed — any job (System screen lists it)', 'Maintenance job failed: lane-silence-watchdog'],
  ['maintenance job suppressed', 'Maintenance job suppressed: recall-index'],
  ['catchup loop restarted (watchdog notice)', 'Catchup loop restarted'],
  ['catchup aborted (lock lost)', 'Catchup aborted (lock lost)'],
  ['catchup aborted (budget exceeded)', 'Catchup aborted (budget exceeded)'],
  ['worker benched — quota/balance exhausted', 'Worker zclaude benched — account quota/balance exhausted'],
  ['clobber-sentinel cannot run', 'clobber-sentinel cannot run'],
  ['quota source drift', 'Quota source drift: agy'],
  ['quota state stale', 'Quota state stale · agy, codex'],
  ['nonpaged pool breach', 'Nonpaged kernel pool crossed its alert threshold'],
  ['maintenance ledger stale', 'Maintenance ledger stale'],
  ['reminders-liveness failure', 'reminders-liveness FAILURE: heartbeat-stale'],
  ['reminders-liveness skipped-due variant', 'reminders-liveness FAILURE: skipped-due-reminder'],
  ['bus-deliver injection failure', 'bus-deliver: cannot inject mail at claude@demo-repo#123'],
];

// KEEP-PAGING families (brief): a subject from each must never match.
const KEEP_PAGING_SUBJECTS: Array<[string, string]> = [
  ['skill failure', 'Skill failed: commit'],
  ['worker auth expired (agy re-auth page)', 'Worker auth expired: agy'],
  ['worker benched — authentication failure (needs re-sign-in)', 'Worker agy benched — authentication failure'],
  ['reminders skill failure', 'Skill failed: reminders'],
  ['nonpaged pool EARLY WARNING (not in the demote list)', 'Nonpaged kernel pool early warning'],
  ['skill exhausted', 'Skill exhausted: investigate-flagged'],
  ['voice-inbox stuck (the family that caught the 2026-11-17 incident)', 'voice-inbox task stuck: vi-abc123def456'],
  ['daily-mail-brief failure', 'Daily brief failed: LLM exhausted'],
  ['doctor verdict', 'doctor: BLOCKED'],
  ['async escalation', 'Async run needs attention: lane-urb-logs'],
  ['push-cadence failure (1st night, pushcad wave 2026-11-18)', 'Daily push failed'],
  ['push-cadence failure escalation (2nd+ consecutive night)', 'Daily push failed 2 nights in a row'],
  ['sqlite split hazard (single-sqlite wave 2026-11-23)', 'The inbox app may lose answers until it is rebuilt'],
];

describe('alert demotion — family table', () => {
  it('matches every demoted family subject from the 48h card inventory', async () => {
    const { isLogOnlyAlertFamily } = await import('../src/lib/alert-demotion.js');
    for (const [label, subject] of DEMOTED_SUBJECTS) {
      assert.equal(isLogOnlyAlertFamily(subject), true, `should be demoted: ${label} (${subject})`);
    }
  });

  it('never matches a keep-paging family', async () => {
    const { isLogOnlyAlertFamily } = await import('../src/lib/alert-demotion.js');
    for (const [label, subject] of KEEP_PAGING_SUBJECTS) {
      assert.equal(isLogOnlyAlertFamily(subject), false, `must keep paging: ${label} (${subject})`);
    }
  });
});

// --- notifyUser integration through the real seam ---------------------------
// Same demux-mock harness as notify.test.ts (WP-06: the pwa card door is the
// only transport, so "no card" == zero deliverOperatorOutput calls).

interface DemuxCall { subject: string; body: string; destination?: any; opts?: any }

let demuxCalls: DemuxCall[] = [];
let demuxRestore: (() => void) | null = null;

function setupDemuxMock(): DemuxCall[] {
  // require(), never dynamic import(): the patch must hit the raw module.exports
  // object that notify.js's require cache holds (notify.test.ts harness note).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ou = require('../src/lib/operator-output.js') as any;
  const real = ou.deliverOperatorOutput;
  ou.deliverOperatorOutput = async (input: DemuxCall) => {
    demuxCalls.push(input);
    return {
      delivered: true,
      channel: 'pwa',
      requestedChannel: 'pwa',
      reason: 'sent',
      refId: 's-mockref000001',
      taskId: 'vi-mock000000001',
      key: input.destination?.conversation ?? '0_0',
    };
  };
  demuxRestore = () => { ou.deliverOperatorOutput = real; };
  demuxCalls = [];
  return demuxCalls;
}

afterEach(async () => {
  if (demuxRestore) { demuxRestore(); demuxRestore = null; }
});

function dedupPath(key: string): string {
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 16);
  return join(tempDir, 'alert-state', `${hash}.json`);
}

async function dedupFileExists(key: string): Promise<boolean> {
  return readFile(dedupPath(key), 'utf8').then(() => true).catch(() => false);
}

async function readNotifyLogRows(): Promise<Array<Record<string, any>>> {
  const raw = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8').catch(() => '');
  return raw.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
}

describe('notifyUser — log-only demotion (Fix C, 2026-11-17)', () => {
  const ROUTE_ENV_KEYS = ['PA_NOTIFY_DISABLED', 'PA_ALERTS_CHAT_ID', 'PA_ALERTS_THREAD_ID', 'TELEGRAM_BOT_TOKEN'];
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ROUTE_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ROUTE_ENV_KEYS) {
      if (savedEnv[key] !== undefined) process.env[key] = savedEnv[key];
      else delete process.env[key];
    }
  });

  it('a demoted family returns log-only: no card, no dedup state, no digest entry', async () => {
    const calls = setupDemuxMock();
    const { notifyUser } = await import('../src/lib/notify.js');

    const result = await notifyUser(
      'Lane silent · 60+ min with wave incomplete',
      'Free-stack lane status at x has been silent for 61 minutes with wave incomplete.',
      { dedupKey: 'lane-silence:incomplete-wave', dedupInstance: 'status.json', severity: 'warn' },
    );

    assert.equal(result.sent, false);
    assert.equal(result.suppressed, false);
    assert.equal(result.reason, 'log-only');
    assert.equal(calls.length, 0, 'the card transport must never be reached for a demoted family');
    assert.equal(await dedupFileExists('lane-silence:incomplete-wave'), false, 'demoted families write no alert-state');
    assert.equal(await dedupFileExists('lane-silence:incomplete-wave\u0000status.json'), false, 'no instance-scoped state either');
  });

  it('the census feed survives: attempting + result rows still land in app.log.jsonl', async () => {
    setupDemuxMock();
    const { notifyUser } = await import('../src/lib/notify.js');
    const { flushLog } = await import('../src/lib/log.js');

    await notifyUser('bg-orphan: 1 orphaned descendant(s) of codex', 'body', { dedupKey: 'bg-orphan-x' });
    await flushLog();

    const rows = await readNotifyLogRows();
    const attempting = rows.find((r) => r.module === 'notify' && r.message === 'attempting' && r.subject === 'bg-orphan: 1 orphaned descendant(s) of codex');
    const result = rows.find((r) => r.module === 'notify' && r.message === 'result' && r.subject === 'bg-orphan: 1 orphaned descendant(s) of codex');
    assert.ok(attempting, "the 'attempting' census row must still be logged for a demoted family");
    assert.ok(result, "the 'result' census row must still be logged for a demoted family");
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'log-only');
  });

  it('control: a keep-paging subject still reaches the card transport (the gate can fail)', async () => {
    process.env.PA_NOTIFY_DISABLED = '0';
    // Resolvable route so the send path runs to the demux seam.
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\n');
    const calls = setupDemuxMock();
    const { notifyUser } = await import('../src/lib/notify.js');

    const result = await notifyUser('Worker auth expired: agy', 'body', { dedupKey: 'worker-auth-expired-agy' });

    assert.equal(result.sent, true, 'a keep-paging family must still deliver');
    assert.equal(calls.length, 1, 'control proves the demotion gate discriminates');
  });
});


describe('alert dedup normalization (2026-11-17, WP-N)', () => {
  it('normalizeAlertBodyForDedup strips per-run volatile fragments and collapses whitespace', async () => {
    const { normalizeAlertBodyForDedup } = await import('../src/lib/alert-dedup.js');
    const a = normalizeAlertBodyForDedup('Skill failed: reminders\nDuration: 6.4s\n_Ref: s-0123456789ab_\nat 2026-11-17T09:28:59.753Z pid=1234 PID 99');
    const b = normalizeAlertBodyForDedup('Skill failed: reminders\nDuration: 120ms\n_Ref: s-fedcba987654_\nat 2026-11-18T10:00:00Z pid 77   PID 5');
    assert.equal(a, b);
    assert.ok(!/Duration|\d{4}-\d\d-\d\d|_Ref/.test(a));
    assert.ok(a.includes('Skill failed: reminders'));
  });

  it('a repeat of Skill failed: reminders differing only by Duration is an UNCHANGED body (count 2, window 2h); a different traceback resets (count 1)', async () => {
    process.env.PA_NOTIFY_DISABLED = '0';
    await createTempSecrets(tempDir, 'PA_ALERTS_CHAT_ID=-100777\n');
    setupDemuxMock();
    const { notifyUser } = await import('../src/lib/notify.js');
    const body = (d: string, err: string) => `Skill failed: reminders\nDuration: ${d}\n${err}`;
    const readRec = async (key: string) => JSON.parse(await readFile(dedupPath(key), 'utf8'));
    // Backdate the confirmed-delivery anchor past the 1h base window so the NEXT
    // send is not window-suppressed and its record exposes the hash verdict:
    // same hash => count+1 / doubled window; changed hash => count 1 / base window.
    const backdate = async (key: string) => {
      const rec = await readRec(key);
      rec.timestamp = new Date(Date.now() - 2 * 3_600_000).toISOString();
      await writeFile(dedupPath(key), JSON.stringify(rec), 'utf8');
    };

    const same = 'skill-failed-reminders-same';
    const r1 = await notifyUser('Skill failed: reminders', body('6.4s', 'ModuleNotFoundError: telegram_notify'), { dedupKey: same });
    assert.equal(r1.sent, true);
    assert.equal((await readRec(same)).count, 1);
    await backdate(same);
    const r2 = await notifyUser('Skill failed: reminders', body('7.9s', 'ModuleNotFoundError: telegram_notify'), { dedupKey: same });
    assert.equal(r2.sent, true);
    const recSame = await readRec(same);
    assert.equal(recSame.count, 2, 'Duration-only repeat must read as an UNCHANGED body (escalation advanced)');
    assert.equal(recSame.windowMs, 2 * 3_600_000, 'unchanged-body escalation doubles the window');

    const changed = 'skill-failed-reminders-changed';
    await notifyUser('Skill failed: reminders', body('6.4s', 'ModuleNotFoundError: telegram_notify'), { dedupKey: changed });
    await backdate(changed);
    const r3 = await notifyUser('Skill failed: reminders', body('7.9s', 'KeyError: other traceback'), { dedupKey: changed });
    assert.equal(r3.sent, true);
    const recChanged = await readRec(changed);
    assert.equal(recChanged.count, 1, 'a different traceback is a CHANGED body: count resets');
    assert.equal(recChanged.windowMs, 3_600_000);
  });

  it('bodyHashOf hashes the normalized body (one function for notify + card door)', async () => {
    const { bodyHashOf } = await import('../src/lib/alert-dedup.js');
    assert.equal(bodyHashOf('x Duration: 1s'), bodyHashOf('x Duration: 99ms'));
    assert.notEqual(bodyHashOf('x error A'), bodyHashOf('x error B'));
  });
});
