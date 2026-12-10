/**
 * Delivery-demux END-TO-END suite (channel wave W3 WP-6, gate G6.1 — the
 * plan's W3 gates (a)–(e)): `deliverOperatorOutput` (pa/src/lib/
 * operator-output.ts) proven on a hermetic scratch PA_HOME — real
 * `task_complete.py --create` subprocesses, real ledger, real config.yaml +
 * registry + secrets.env, real DLQ file. No LLM worker, no network send (the
 * transport is the injected `cardFn` spy only - WP-06 makes the card door the
 * ONE transport; the former telegram spy died with that arm), no deployment
 * secrets (ambient env is
 * scrubbed per arm — ambient PA_OPERATOR_USER_ID, the PA_ALERTS family and
 * the TELEGRAM family are all deleted so a deployment env can never steer a
 * resolution or a send).
 *
 * Arms (spec §WP-6 item 1, each exact-asserted):
 *   a  conversation '0_5' + channels.pwa enabled ⇒ REAL card subprocess ⇒
 *      ledger row source='skill', skill='pa-delivery', routed_to='0_5',
 *      state='done' + its task.completed event (joined on cardRefId) ⇒
 *      {delivered:true, channel:'pwa'} (plan gate (a)-1).
 *   b  '0_5' + channels.pwa.enabled:false + telegram.default_conversation
 *      '0_5' + pwa disabled, no pwa target ⇒ fail-open card door on '0_5',
 *      channel:'telegram', demotedFrom:'0_5' (plan gate (a)-2).
 *   c  DLQ round-trip: a stubbed cardFn failure lands one entry in
 *      ~/.pa/voice-inbox/delivery-dlq.jsonl ⇒ flushDeliveryDlq replays it
 *      through the REAL card transport ⇒ entry consumed, file unlinked,
 *      ledger row exists (plan gate (c)).
 *   d  `pa notify --topic-thread 0_5` as a real node subprocess ⇒ stdout
 *      `Alert sent (pwa card vi-` + ledger row skill='pa-notify' (plan
 *      gate (d)).
 *   e  No-channels control: absent `channels:` ⇒ explicit '-100_9'
 *      conversation AND the PA_ALERTS_* env family resolve to the telegram
 *      transport byte-identical to today (the W2 G5.3 analog — zero
 *      behavior change without a channels block).
 *
 * Hermeticity: process.env.PA_HOME pins the scratch dir for the whole arm;
 * every pa module (demux, DLQ, config, registry reader, secrets loader) and
 * every spawned python (`task_complete.py`'s pa_home()) reads it. Tenant
 * resolution is pinned by PA_VOICE_INBOX_TENANT=t-42 (the seeded tenant).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLedger, upsertTenant, createTask, tenantIdForTelegramUser } from '../ledger.js';
import {
  deliverOperatorOutput,
  type CardInput,
} from '../../../../pa/dist/src/lib/operator-output.js';
import {
  flushDeliveryDlq,
  loadDeliveryDlq,
  deliveryDlqPath,
} from '../../../../pa/dist/src/lib/delivery-dlq.js';

// dist/tests/<file>.js → repo root is four segments up (same anchor as
// channel-engine-e2e.test.ts — repoRootFromModule is for flat dist modules).
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PA_BIN = join(REPO_ROOT, 'pa', 'dist', 'bin', 'pa.js');
const TENANT_ID = tenantIdForTelegramUser(42); // 't-42'

// ---------------------------------------------------------------------------
// Fixture + env helpers (channel-engine-e2e precedent)
// ---------------------------------------------------------------------------

interface Fixture {
  dir: string;          // scratch PA_HOME
  viDir: string;        // <dir>/voice-inbox
  db: Database.Database;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'vi-delivery-e2e-'));
  const viDir = join(dir, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });
  const db = openLedger(join(viDir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 42, telegramChatId: 0, displayName: 'Operator' });
  // Seed one ordinary task (the channel-engine-e2e ledger-seeding precedent) —
  // proves the fixture's ledger is live before the card transport writes.
  createTask(db, TENANT_ID, { source: 'text', requestText: 'seed task' });
  return {
    dir,
    viDir,
    db,
    cleanup: () => {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Pin the env this suite needs; every caller restores via the returned fn.
 *  Ambient deployment vars are DELETED — a real TELEGRAM_CHAT_ID or
 *  PA_ALERTS_* value would silently steer a resolution tier the arm is not
 *  testing, and PA_OPERATOR_USER_ID would beat the single-tenant fallback. */
function pinEnv(dir: string, extra: Record<string, string | undefined> = {}): () => void {
  const names: Record<string, string | undefined> = {
    PA_HOME: dir,
    PA_VOICE_INBOX_TENANT: TENANT_ID,   // deterministic tenant for task_complete.py --create
    PA_NOTIFY_DISABLED: undefined,      // deliveries must reach their transport
    PA_OPERATOR_USER_ID: undefined,
    TYPESAFE_API_KEY: undefined,
    TELEGRAM_BOT_TOKEN: undefined,      // secrets.env only — never env-sourced
    TELEGRAM_CHAT_ID: undefined,
    PA_ALERTS_CHAT_ID: undefined,
    PA_ALERTS_THREAD_ID: undefined,
    PA_ALERTS_CONVERSATION: undefined,
    PA_PWA_CARD_DISABLED: undefined,
    PA_PYTHON: undefined,               // the transport defaults to 'python'
    ...extra,
  };
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(names)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** pa's loadConfig hard-requires a `workers:` array (channel-engine-e2e
 *  precedent); `channelsYaml` is the raw `channels:` block body. */
function writeConfig(fx: Fixture, channelsYaml: string): void {
  writeFileSync(
    join(fx.dir, 'config.yaml'),
    'workers:\n' +
    '  - name: e2e-fake\n    command: node\n    args: []\n    check: "node --version"\n' +
    'voice_inbox:\n  inbox_topic: "0_0"\n' +
    channelsYaml,
    'utf8',
  );
}

const PWA_ON =
  'channels:\n' +
  '  telegram:\n    enabled: true\n' +
  '  pwa:\n    enabled: true\n    default_conversation: "0_5"\n';

const PWA_OFF_DEMOTE =
  'channels:\n' +
  '  telegram:\n    enabled: true\n    default_conversation: "-100_9"\n' +
  '  pwa:\n    enabled: false\n';

/** The registry the demux's resolveConversationChannel reads: lane 0_5 stamped
 *  pwa, telegram topic -100_9 stamped telegram (explicit fields — the scope
 *  rule would derive both, the stamps pin the registry-read arm too). */
function writeRegistry(fx: Fixture): void {
  writeFileSync(
    join(fx.dir, 'telegram-topic-names.json'),
    JSON.stringify({
      '0': {
        '5': { name: 'E2E Lane', channel: 'pwa', description: 'delivery-demux e2e lane' },
      },
      '-100': {
        '9': { name: 'Telegram Demote', channel: 'telegram', description: 'e2e demote target' },
      },
    }),
    'utf8',
  );
}

interface SkillRow {
  task_id: string;
  source: string;
  skill: string;
  state: string;
  routed_to: string | null;
  request_text: string;
  result_summary: string | null;
}

function skillRows(fx: Fixture): SkillRow[] {
  return fx.db
    .prepare("SELECT task_id, source, skill, state, routed_to, request_text, result_summary FROM tasks WHERE source = 'skill'")
    .all() as SkillRow[];
}

// ---------------------------------------------------------------------------
// Spies (the hermeticity boundary — telegram transport is never real)
// ---------------------------------------------------------------------------

interface CardCall {
  card: { homeTopic?: string; body: string; skill: string };
}

function cardSpy(): {
  calls: CardCall[];
  fn: NonNullable<Parameters<typeof deliverOperatorOutput>[0]['opts']>['cardFn'];
} {
  const calls: CardCall[] = [];
  const fn = (async (card: CardCall['card']) => {
    calls.push({ card });
    return { ok: true, taskId: 'vi-e2ecard00001', cardRefId: 's-e2ecard00001' };
  }) as NonNullable<Parameters<typeof deliverOperatorOutput>[0]['opts']>['cardFn'];
  return { calls, fn };
}

// ---------------------------------------------------------------------------
// Arms a–e
// ---------------------------------------------------------------------------

describe('delivery demux E2E (W3 WP-6, gate G6.1)', () => {
  it('arm a: pwa-enabled 0_5 ⇒ REAL task_complete.py --create ⇒ born-done skill card + task.completed event', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    try {
      writeRegistry(fx);
      writeConfig(fx, PWA_ON);
      const res = await deliverOperatorOutput({
        subject: 'E2E delivery a',
        body: 'arm a body — delivered as a pwa card',
        destination: { conversation: '0_5' },
        opts: { paHomeDir: fx.dir },
      });
      assert.equal(res.delivered, true, `delivery must succeed: ${JSON.stringify(res)}`);
      assert.equal(res.channel, 'pwa');
      assert.equal(res.requestedChannel, 'pwa');
      assert.equal(res.key, '0_5');
      assert.equal(res.reason, 'sent');
      assert.equal(res.demotedFrom, undefined, 'no demotion on an enabled channel');
      assert.equal(res.dlqQueued, undefined, 'a success never touches the DLQ');
      assert.ok(typeof res.cardRefId === 'string' && res.cardRefId.length > 0, 'the card ack ref_id must propagate');

      const rows = skillRows(fx);
      assert.equal(rows.length, 1, 'exactly one skill card row');
      const row = rows[0];
      assert.equal(row.skill, 'pa-delivery', 'the demux default skill name');
      assert.equal(row.state, 'done', 'born-done deliverable');
      assert.equal(row.routed_to, '0_5', '--home-topic landed as routed_to');
      assert.equal(row.request_text, 'E2E delivery a', 'the subject is the card title/request_text');
      assert.equal(row.result_summary, 'arm a body — delivered as a pwa card', 'the body is the card summary');
      const events = fx.db
        .prepare("SELECT ref_id FROM events WHERE task_id = ? AND kind = 'task.completed'")
        .all(row.task_id) as Array<{ ref_id: string }>;
      assert.equal(events.length, 1, 'exactly one task.completed event');
      assert.equal(events[0].ref_id, res.cardRefId, 'cardRefId joins the delivery to the card event');
      assert.equal(existsSync(deliveryDlqPath(fx.dir)), false, 'no DLQ file on a clean delivery');
    } finally {
      restore();
      fx.cleanup();
    }
  });

  it('arm b: pwa.enabled:false demotes 0_5 ⇒ telegram spy on -100_9, demotedFrom recorded', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    try {
      writeRegistry(fx);
      writeConfig(fx, PWA_OFF_DEMOTE);
      const spy = cardSpy();
      const res = await deliverOperatorOutput({
        subject: 'E2E delivery b',
        body: 'arm b body — fail-open onto the card door',
        destination: { conversation: '0_5' },
        opts: { paHomeDir: fx.dir, cardFn: spy.fn },
      });
      assert.equal(res.delivered, true, `demoted delivery must succeed: ${JSON.stringify(res)}`);
      // WP-06 re-anchor: the demotion TARGET is pwa-only — a literally-disabled
      // pwa with no valid pwa default_conversation fails open onto the card
      // door on the RESOLVED key (never silent, never an invented destination).
      assert.equal(res.channel, 'pwa', 'the card door is the own transport');
      assert.equal(res.requestedChannel, 'pwa');
      assert.equal(res.demotedFrom, undefined, 'no valid target — never a demotion');
      assert.equal(res.key, '0_5', 'delivered on the resolved key');
      assert.equal(spy.calls.length, 1, 'exactly one card delivery');
      assert.equal(spy.calls[0].card.homeTopic, '0_5', 'the resolved key rides homeTopic');
      assert.equal(spy.calls[0].card.body, 'arm b body — fail-open onto the card door', 'body verbatim (no ref trailer on the card transport)');
      assert.equal(skillRows(fx).length, 0, 'the injected spy carried it — no ledger card');
    } finally {
      restore();
      fx.cleanup();
    }
  });

  it('arm c: cardFn failure DLQs the entry; flushDeliveryDlq replays through the REAL card transport', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    try {
      writeRegistry(fx);
      writeConfig(fx, PWA_ON);
      const cardCalls: CardInput[] = [];
      const res = await deliverOperatorOutput({
        subject: 'E2E delivery c',
        body: 'arm c body — first attempt fails into the DLQ',
        destination: { conversation: '0_5' },
        opts: {
          paHomeDir: fx.dir,
          cardFn: async (card) => {
            cardCalls.push(card);
            return { ok: false, reason: 'card-failed', detail: 'forced e2e transport failure' };
          },
        },
      });
      assert.equal(res.delivered, false);
      assert.equal(res.reason, 'send-failed', 'a card transport failure maps to send-failed');
      assert.equal(res.dlqQueued, true, 'a plausibly-transient failure must land in the DLQ');
      const dlqFile = deliveryDlqPath(fx.dir);
      assert.ok(existsSync(dlqFile), 'delivery-dlq.jsonl exists');
      const { entries } = await loadDeliveryDlq({ paHomeDir: fx.dir });
      assert.equal(entries.length, 1, 'exactly one queued entry');
      assert.equal(entries[0].destination, '0_5', 'the stored key is the pre-demotion intent');
      assert.equal(entries[0].skill, 'pa-delivery');
      assert.equal(entries[0].reason, 'card-failed');
      assert.equal(entries[0].ref_id, res.refId, 'the delivery ref is stored for forensics');

      // Flush with the REAL transport: the replay re-resolves '0_5' → pwa →
      // the default card subprocess → a real card lands in the ledger.
      const flushed = await flushDeliveryDlq({ paHomeDir: fx.dir });
      assert.equal(flushed.delivered, 1, `the replay must deliver: ${JSON.stringify(flushed)}`);
      assert.equal(flushed.remaining, 0);
      assert.equal(flushed.retried, 0);
      assert.equal(existsSync(dlqFile), false, 'empty remaining ⇒ the file is unlinked');
      const rows = skillRows(fx);
      assert.equal(rows.length, 1, 'the replay produced exactly one card');
      assert.equal(rows[0].skill, 'pa-delivery', 'the stored skill rode the replay');
      assert.equal(rows[0].routed_to, '0_5');
      assert.equal(rows[0].request_text, 'E2E delivery c');
      assert.equal(rows[0].state, 'done');
      const done = fx.db
        .prepare("SELECT kind FROM events WHERE task_id = ? AND kind = 'task.completed'")
        .all(rows[0].task_id);
      assert.equal(done.length, 1, 'the replayed card carries its completed event');
    } finally {
      restore();
      fx.cleanup();
    }
  });

  it('arm d: `pa notify --topic-thread 0_5` subprocess ⇒ stdout `Alert sent (pwa card vi-` + pa-notify ledger row', async () => {
    const fx = makeFixture();
    const restore = pinEnv(fx.dir);
    try {
      writeRegistry(fx);
      writeConfig(fx, PWA_ON);
      // The inbox machine-noise gate (machine_noise.py OPERATOR_KEEP) drops pa-notify cards
      // whose title is off the keep list, so the subject uses the kept 'Release flow ' family.
      const r = await new Promise<{ code: number; stdout: string; stderr: string }>((res) => {
        execFile(
          process.execPath,
          [PA_BIN, 'notify', '--subject', 'Release flow E2E notify', '--body', 'arm d body — pa notify over the demux', '--topic-thread', '0_5'],
          { env: { ...process.env }, timeout: 120_000 },
          (err, stdout, stderr) => {
            const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
            res({ code, stdout: String(stdout), stderr: String(stderr) });
          },
        );
      });
      assert.equal(r.code, 0, `pa notify exited ${r.code}: stderr=${r.stderr.slice(0, 500)}`);
      assert.ok(
        r.stdout.includes('Alert sent (pwa card vi-'),
        `stdout must carry the pwa card line, got: ${r.stdout.slice(0, 300)}`,
      );
      const rows = skillRows(fx);
      assert.equal(rows.length, 1, 'the notify produced exactly one card');
      assert.equal(rows[0].skill, 'pa-notify', 'pa notify passes skillName pa-notify');
      assert.equal(rows[0].routed_to, '0_5');
      assert.equal(rows[0].request_text, 'Release flow E2E notify');
      assert.equal(rows[0].state, 'done');
    } finally {
      restore();
      fx.cleanup();
    }
  });

  it('arm e: absent channels: — explicit -100_9 AND the PA_ALERTS env family resolve telegram byte-identical', async () => {
    const fx = makeFixture();
    // The env-family arm pins its own PA_ALERTS_* values — the tier-2 pick
    // chain must behave exactly as today (no channels block anywhere).
    const restore = pinEnv(fx.dir, { PA_ALERTS_CHAT_ID: '-100777', PA_ALERTS_THREAD_ID: '33' });
    try {
      writeRegistry(fx);
      writeConfig(fx, ''); // no channels: block at all
      const spy = cardSpy();

      // e1: an explicit telegram conversation key → telegram transport.
      const r1 = await deliverOperatorOutput({
        subject: 'E2E delivery e1',
        body: 'arm e body — explicit telegram key',
        destination: { conversation: '-100_9' },
        opts: { paHomeDir: fx.dir, cardFn: spy.fn },
      });
      assert.equal(r1.delivered, true, `explicit-key delivery must succeed: ${JSON.stringify(r1)}`);
      assert.equal(r1.channel, 'telegram');
      assert.equal(r1.requestedChannel, 'telegram');
      assert.equal(r1.demotedFrom, undefined, 'no channels block ⇒ demotion can never fire');
      assert.equal(spy.calls[0].card.homeTopic, '-100_9', 'the key rides the card door verbatim');

      // e2: no destination at all → the env-family pick chain (PA_ALERTS_*)
      // composes the same topic it always has — the zero-behavior-change arm.
      const r2 = await deliverOperatorOutput({
        subject: 'E2E delivery e2',
        body: 'arm e body — env-family resolution',
        destination: {},
        opts: { paHomeDir: fx.dir, cardFn: spy.fn },
      });
      assert.equal(r2.delivered, true, `env-family delivery must succeed: ${JSON.stringify(r2)}`);
      assert.equal(r2.channel, 'telegram');
      assert.equal(r2.key, '-100777_33', 'PA_ALERTS_CHAT_ID + PA_ALERTS_THREAD_ID compose the key');
      assert.equal(spy.calls.length, 2);
      assert.equal(spy.calls[1].card.homeTopic, '-100777_33', 'the composed env-family key rides the card door');

      // e3: the caller-topic tier composes the same way it did pre-W3.
      const r3 = await deliverOperatorOutput({
        subject: 'E2E delivery e3',
        body: 'arm e body — caller topic',
        destination: { topic: { chat_id: '-10055', thread_id: 7 } },
        opts: { paHomeDir: fx.dir, cardFn: spy.fn },
      });
      assert.equal(r3.delivered, true);
      assert.equal(spy.calls[2].card.homeTopic, '-10055_7', 'the caller topic composes onto the card door');
      assert.equal(skillRows(fx).length, 0, 'the injected spy carried all three — no ledger cards');
    } finally {
      restore();
      fx.cleanup();
    }
  });
});
