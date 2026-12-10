import './test-env-guard.js';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, rm, copyFile, readFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

const ROOT = join(tmpdir(), `rate-limit-replay-test-${process.pid}`);
const PA_HOME = join(ROOT, 'pa-home');
const FAKE_HOME = join(ROOT, 'home');
const CONFIG_DIR = join(ROOT, 'cli-config', 'claude');
const SLUG_DIR = join(CONFIG_DIR, 'projects', '-home-example');
const DEFAULT_SLUG_DIR = join(FAKE_HOME, '.claude', 'projects', '-home-example');
const FIXTURES = join(__dirname, '..', '..', 'tests', 'fixtures');
process.env.PA_HOME = PA_HOME;
process.env.PA_NOTIFY_DISABLED = '1';

const ROW_24_RAW = 'API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at ';
const ROW_9_RAW = "⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY or another auth source is set and takes precedence over your claude.ai login · Unset it to load your organization's connectors\n";
const KEY = 'sk-ant-api03-' + 'A'.repeat(40);

describe('rate-limit replay', () => {
  const SAVED: Record<string, string | undefined> = {};
  const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'];
  let replayEntries: typeof import('../src/lib/rate-limit-replay.js').replayEntries;

  before(async () => {
    await mkdir(PA_HOME, { recursive: true });
    await writeFile(join(PA_HOME, 'config.yaml'), [
      'workers:',
      '  - name: zclaude',
      '    command: zclaude',
      '    args: []',
      '    check: "true"',
      '    state_dir: ~/.claude/projects',
      "    state_pattern: '*.jsonl'",
      '',
    ].join('\n'), 'utf8');
    await mkdir(SLUG_DIR, { recursive: true });
    await mkdir(DEFAULT_SLUG_DIR, { recursive: true });
    await copyFile(join(FIXTURES, 'zclaude-1310-session.jsonl'), join(SLUG_DIR, 'c6529cd3-baae-4260-a412-198c5c7a431c.jsonl'));
    for (const k of ENV_KEYS) SAVED[k] = process.env[k];
    process.env.HOME = FAKE_HOME;
    process.env.USERPROFILE = FAKE_HOME;
    process.env.CLAUDE_CONFIG_DIR = CONFIG_DIR;
    ({ replayEntries } = await import('../src/lib/rate-limit-replay.js'));
  });

  after(async () => {
    for (const k of ENV_KEYS) {
      if (SAVED[k] === undefined) delete process.env[k];
      else process.env[k] = SAVED[k];
    }
    await rm(ROOT, { recursive: true, force: true });
  });

  it('replays a relocated 1310 miss as handled, a banner as noise and an evidence-less 429 as a gap — without touching the operator ledger', async () => {
    const verdicts = await replayEntries([
      { timestamp: '2026-12-08T11:37:35.152Z', worker: 'zclaude', raw: ROW_24_RAW, session_id: 'c6529cd3-baae-4260-a412-198c5c7a431c', reason: 'no-session-evidence' },
      { timestamp: '2026-12-07T05:38:50.325Z', worker: 'zclaude', raw: ROW_9_RAW, session_id: 'e3ff42ab-e8f6-4bbe-a739-c880274cddec', reason: 'minutes-zero' },
      { timestamp: '2026-12-08T11:37:35.152Z', worker: 'zclaude', raw: ROW_24_RAW, session_id: 'no-such-session' },
    ]);
    assert.deepEqual(verdicts[0], { index: 0, verdict: 'handled', classification: 'usage-limit-session', minutes: 7605 });
    assert.deepEqual(verdicts[1], { index: 1, verdict: 'noise' });
    assert.equal(verdicts[2]!.verdict, 'gap');
    assert.equal(verdicts[2]!.missReason, 'no-session-evidence');
    assert.equal(verdicts[2]!.missRaw, ROW_24_RAW);
    assert.equal(verdicts[2]!.evidenceFound, false);
    let ledgerExists = true;
    try { await readFile(join(PA_HOME, 'rate-limit-unparseable.jsonl'), 'utf8'); } catch { ledgerExists = false; }
    assert.equal(ledgerExists, false, 'the operator ledger must stay untouched');
    assert.equal(process.env.PA_HOME, PA_HOME);
    assert.ok(Math.abs(Date.now() - new Date().getTime()) < 5000, 'Date.now restored');
  });

  it("a gap's excerpt drops prompt lines, the home path and secrets", async () => {
    const text = `429 request rejected, please try later ${KEY}`;
    const ts = Date.parse('2026-12-08T10:00:00.000Z');
    const lines = [
      { type: 'user', message: { content: 'secret prompt words 429' }, cwd: FAKE_HOME, timestamp: new Date(ts - 5000).toISOString() },
      {
        type: 'system', subtype: 'api_error', level: 'error',
        error: { status: 429, message: text, formatted: text },
        retryAttempt: 10, maxRetries: 10, cwd: FAKE_HOME, timestamp: new Date(ts).toISOString(),
      },
      {
        type: 'assistant', isApiErrorMessage: true, apiErrorStatus: 429, cwd: FAKE_HOME,
        message: { model: '<synthetic>', content: [{ type: 'text', text }] }, timestamp: new Date(ts).toISOString(),
      },
      // Not evidence (verify 2026-12-09): instruction/environment attachments, the request
      // shape and ordinary model text all match the keep pattern but carry no error.
      { type: 'attachment', attachment: { type: 'instructions', content: 'BRAIN-TEXT-MARKER quota rules' }, timestamp: new Date(ts).toISOString() },
      { type: 'api-request-shape', shape: { note: 'SHAPE-MARKER reset' }, timestamp: new Date(ts).toISOString() },
      { type: 'assistant', message: { model: 'm', content: [{ type: 'text', text: 'MODEL-TEXT-MARKER the rate limit resets soon' }] }, timestamp: new Date(ts).toISOString() },
    ];
    await writeFile(join(DEFAULT_SLUG_DIR, 'gap-sess.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    const verdicts = await replayEntries([
      { timestamp: new Date(ts + 1000).toISOString(), worker: 'zclaude', raw: text, session_id: 'gap-sess' },
    ]);
    const v = verdicts[0]!;
    assert.equal(v.verdict, 'gap');
    assert.equal(v.missReason, 'unknown-pattern');
    assert.equal(v.evidenceFound, true);
    assert.ok(v.excerpt!.includes('request rejected'));
    assert.ok(!v.excerpt!.includes('secret prompt words'));
    assert.ok(!v.excerpt!.includes(FAKE_HOME));
    assert.ok(!v.excerpt!.includes('A'.repeat(40)));
    for (const marker of ['BRAIN-TEXT-MARKER', 'SHAPE-MARKER', 'MODEL-TEXT-MARKER']) {
      assert.ok(!v.excerpt!.includes(marker), `non-error line leaked into the excerpt: ${marker}`);
    }
  });

  it("the excerpt's char budget keeps the newest events, ending with the final retry-exhausted one (verify 2026-12-09)", async () => {
    const ts = Date.parse('2026-12-08T09:00:00.000Z');
    const lines: object[] = [];
    for (let i = 1; i <= 10; i++) {
      const msg = `429 request rejected, please try later attempt-${i}`;
      lines.push({
        type: 'system', subtype: 'api_error', level: 'error', error: { status: 429, message: msg, formatted: msg },
        pad: 'p'.repeat(450), retryAttempt: i, maxRetries: 10, timestamp: new Date(ts - (11 - i) * 1000).toISOString(),
        parentUuid: 'e'.repeat(36), uuid: 'f'.repeat(36), sessionId: 'long-sess', cwd: FAKE_HOME,
      });
    }
    const finalText = '429 request rejected, please try later FINAL-EVENT-MARKER';
    // Real event layout: ~200 chars of envelope first, the message (with a bulky usage
    // block before its content) and the error flags after it.
    const envelope = { parentUuid: 'e'.repeat(36), isSidechain: false, uuid: 'f'.repeat(36), sessionId: 'long-sess', cwd: FAKE_HOME, version: '2.1.339' };
    lines.push({
      ...envelope, type: 'assistant', timestamp: new Date(ts).toISOString(),
      message: { id: 'msg', model: '<synthetic>', usage: { note: 'u'.repeat(500) }, content: [{ type: 'text', text: finalText }] },
      isApiErrorMessage: true, apiErrorStatus: 429,
    });
    await writeFile(join(DEFAULT_SLUG_DIR, 'long-sess.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    const [v] = await replayEntries([{ timestamp: new Date(ts + 1000).toISOString(), worker: 'zclaude', raw: finalText, session_id: 'long-sess' }]);
    assert.equal(v!.verdict, 'gap');
    assert.ok(v!.excerpt!.length <= 4000);
    assert.ok(v!.excerpt!.includes('FINAL-EVENT-MARKER'), 'the final event the classifier reads must survive the budget');
    assert.ok(v!.excerpt!.includes('attempt-10'));
    assert.ok(v!.excerpt!.includes('"retryAttempt":10'), 'the retry counter must survive the per-line cap');
    assert.ok(!v!.excerpt!.includes('e'.repeat(36)), 'envelope identifiers are not evidence');
  });

  it('the excerpt scrubs the home path in its JSON-escaped spelling too (a Windows home; verify 2026-12-09)', async () => {
    // A home whose name holds a backslash is written escaped inside JSON, the way every
    // Windows home is. The default tree resolves under this home for the duration.
    const home2 = join(ROOT, 'ho\\me2');
    const dir = join(home2, '.claude', 'projects', '-home-example');
    await mkdir(dir, { recursive: true });
    const msg = `429 request rejected, please try later (log at ${home2}/x.log)`;
    const ts = Date.parse('2026-12-08T08:00:00.000Z');
    const ev = { type: 'system', subtype: 'api_error', error: { status: 429, message: msg }, retryAttempt: 10, maxRetries: 10, timestamp: new Date(ts).toISOString() };
    await writeFile(join(dir, 'esc-sess.jsonl'), JSON.stringify(ev) + '\n', 'utf8');
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    process.env.HOME = home2;
    process.env.USERPROFILE = home2;
    try {
      const [v] = await replayEntries([{ timestamp: new Date(ts + 1000).toISOString(), worker: 'zclaude', raw: msg, session_id: 'esc-sess' }]);
      assert.equal(v!.verdict, 'gap');
      assert.equal(v!.evidenceFound, true);
      assert.ok(v!.excerpt!.includes('request rejected'));
      assert.ok(!v!.excerpt!.includes(JSON.stringify(home2).slice(1, -1)), 'JSON-escaped home leaked');
      assert.ok(!v!.excerpt!.includes('me2'), 'home path leaked');
    } finally {
      process.env.HOME = savedHome;
      process.env.USERPROFILE = savedProfile;
    }
  });

  it('a later, unrelated session file never turns an evidence-less gap into "handled" (verify 2026-12-09: frozen clock vs the latest-file fallback)', async () => {
    // The miss's session is on disk nowhere, and an unrelated session in the default tree is
    // newer than the frozen miss time: the latest-file fallback must not trust a file touched
    // after "now" (it would read the copied 1310 events and classify).
    const otherDir = join(FAKE_HOME, '.claude', 'projects', '-home-other');
    await mkdir(otherDir, { recursive: true });
    const planted = join(otherDir, 'unrelated-later.jsonl');
    await copyFile(join(FIXTURES, 'zclaude-1310-session.jsonl'), planted);
    try {
      const verdicts = await replayEntries([
        { timestamp: '2026-12-08T11:37:35.152Z', worker: 'zclaude', raw: ROW_24_RAW, session_id: 'not-on-disk' },
      ]);
      assert.equal(verdicts[0]!.verdict, 'gap', 'a later unrelated file was trusted as evidence');
      assert.equal(verdicts[0]!.missReason, 'no-session-evidence');
      assert.equal(verdicts[0]!.evidenceFound, false);
    } finally {
      await rm(planted, { force: true });
    }
  });
});
