import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile, readdir, rm } from 'fs/promises';
import { writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { createTempPaHome, createTempSkill, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { runCommand, __runDeliveryTestOpts } from '../src/commands/run.js';
import { flushLog } from '../src/lib/log.js';
import type { CardInput, DeliveryCallOpts } from '../src/lib/operator-output.js';

// Push landing gate (2026-11-23 incident): `pa run push` recorded the worker's
// settled "success" even when the run was torn down mid-work and NOTHING was
// uploaded (meta 20261123-033903-f87144 said success while origin/main sat at
// Nov 11 with 452 commits local). Every consumer inherits the lie — run
// records, conversation retries, backoff resets. The nightly wrapper
// (pa/scripts/push-cadence.mjs) already treats LANDING as authoritative; this
// suite pins the same doctrine on the run command: a `push`-named skill's run
// is successful ONLY when origin/main == local HEAD (real git fixtures, real
// ls-remote/rev-parse — no mocks), downgraded to the honest failure otherwise.
// Scope guard: exactly one skill name is gated; `push-public` and every other
// skill are byte-identical to pre-gate behavior.

process.env.PA_NOTIFY_DISABLED = '1';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-run-push-landing-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  __runDeliveryTestOpts.opts = undefined;
});

afterEach(async () => {
  delete process.env.PA_RUN_PUSH_LANDING_REPO;
  await flushLog();
  await cleanup(tempDir);
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

/** Real git plumbing for the throwaway landing fixtures under scriptDir.
 *  These are real E2E git invocations (init/commit/clone --bare/push), not
 *  mocks — the gate under test shells out to the same binary. */
function git(args: string[], cwd?: string): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${(r.stderr || r.stdout || '').trim()}`);
  }
  return { ok: true, out: (r.stdout || '').trim() };
}

interface LandingFixture {
  repo: string;
  bare: string;
  commitA: string;
}

/** Local repo with commit A on main + a bare origin still AT commit A. */
function makeLandingFixture(): LandingFixture {
  const repo = join(scriptDir, 'landing-repo');
  const bare = `${repo}.git-origin`;
  git(['init', '-b', 'main', repo]);
  git(['config', 'user.email', 'pa-test@example.com'], repo);
  git(['config', 'user.name', 'pa-test'], repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf8');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'commit a'], repo);
  const commitA = git(['rev-parse', 'HEAD'], repo).out;
  git(['clone', '--bare', repo, bare]);
  git(['remote', 'add', 'origin', bare], repo);
  return { repo, bare, commitA };
}

/** Advance the LOCAL repo to commit B, leaving origin at A — the incident
 *  shape (worker settled "success", nothing uploaded). Returns B's sha. */
function advanceLocal(fixture: LandingFixture): string {
  writeFileSync(join(fixture.repo, 'b.txt'), 'b\n', 'utf8');
  git(['add', '-A'], fixture.repo);
  git(['commit', '-m', 'commit b'], fixture.repo);
  return git(['rev-parse', 'HEAD'], fixture.repo).out;
}

const PUSH_OK_OUTPUT = 'Pushing to origin...\n✅ push: pushed deadbeef ("x"), CI green';
const NARRATION_OUTPUT = 'I have launched the push and will report shortly.';

async function configureReportingWorker(name: string, stdout: string): Promise<void> {
  const script = await writeScript(name, `process.stdout.write(${JSON.stringify(stdout)});`);
  await createTempConfig(tempDir, [
    { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
  ], {
    channels: {
      default_mint_channel: 'pwa',
      pwa: { enabled: true, default_conversation: '0_1' },
    },
  });
}

async function createPushSkill(name: string, opts: { strict?: boolean } = {}): Promise<void> {
  const fm = ['operator_output: true'];
  if (opts.strict) fm.push('strict_output: true');
  await createTempSkill(tempDir, name, ['---', fm.join('\n'), '---', 'prompt'].join('\n'));
}

interface CardCall {
  card: CardInput;
  opts: { repoRoot: string; paHomeDir?: string; refId?: string };
}

/** Card-transport spy — records card deliveries without touching the network
 *  or the real task_complete.py subprocess (self-contained per repo
 *  convention: copied, not imported across test files). */
function cardSpy(result: { ok: boolean; taskId?: string } = { ok: true, taskId: 'vi-pushland12345' }): {
  calls: CardCall[];
  fn: NonNullable<DeliveryCallOpts['cardFn']>;
} {
  const calls: CardCall[] = [];
  const fn = (async (card: CardInput, opts: CardCall['opts']) => {
    calls.push({ card, opts });
    return result;
  }) as NonNullable<DeliveryCallOpts['cardFn']>;
  return { calls, fn };
}

/** Clears the module-scope PA_NOTIFY_DISABLED='1' safety flag for the
 *  duration of one delivery-arm exercise — copied from
 *  tests/run-strict-output.test.ts. */
async function withDeliveryEnabled<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PA_NOTIFY_DISABLED;
  delete process.env.PA_NOTIFY_DISABLED;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PA_NOTIFY_DISABLED;
    else process.env.PA_NOTIFY_DISABLED = prev;
  }
}

/** app.log.jsonl entries for the temp PA_HOME, parsed. */
async function readLogEntries(dir: string): Promise<any[]> {
  const raw = await readFile(join(dir, 'app.log.jsonl'), 'utf8').catch(() => '');
  return raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

describe('runCommand — push landing gate (2026-11-23 incident)', () => {
  it('T1 landed: tips equal (pushed, or nothing-to-push) — success stands, card delivered, no landing log row', async () => {
    const fixture = makeLandingFixture();
    git(['push', 'origin', 'main'], fixture.repo); // origin/main == local HEAD
    process.env.PA_RUN_PUSH_LANDING_REPO = fixture.repo;
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('push-ok.js', PUSH_OK_OUTPUT);
    await createPushSkill('push');

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('push'));

    assert.equal(result.success, true, 'equal tips = landed — the settled success stands');
    assert.equal(card.calls.length, 1, 'a landed push delivers its success card');
    await flushLog();
    const entries = await readLogEntries(tempDir);
    assert.equal(entries.find((e) => e.pushLanding !== undefined), undefined,
      'a landed push must not log any pushLanding row');
  });

  it('T2 not-landed (the incident, fixed): origin behind local — settled success downgraded, no success card', async () => {
    const fixture = makeLandingFixture();
    const localHead = advanceLocal(fixture); // local HEAD = B, origin still at A, nothing pushed
    process.env.PA_RUN_PUSH_LANDING_REPO = fixture.repo;
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('push-lied.js', PUSH_OK_OUTPUT);
    await createPushSkill('push');

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('push'));

    assert.equal(result.success, false,
      'a settled-success push whose landing never happened must NOT be recorded success');
    assert.equal(result.exitCode, 0, 'exit 0 with no landing IS the finding — kept as-is');
    assert.ok((result.error ?? '').includes('push not-landed'), 'the failure names the class');
    assert.ok((result.error ?? '').includes('nothing was uploaded'));
    assert.ok((result.error ?? '').includes(localHead), 'the error carries the local HEAD sha');
    assert.equal(card.calls.length, 0, 'no success card is delivered for a push that never landed');

    await flushLog();
    const entries = await readLogEntries(tempDir);
    const row = entries.find((e) => e.level === 'error' && e.pushLanding === 'not-landed');
    assert.ok(row, 'the honest outcome is logged as an error row with pushLanding: not-landed');
    assert.equal(row.remoteTip, fixture.commitA, 'the row records the remote tip');
    assert.equal(row.localHead, localHead, 'the row records the local HEAD');
    assert.equal(row.skill, 'push');

    // The honest outcome chain: every .meta writeLog recorded for this skill is 'error'.
    const logDir = join(tempDir, 'logs', 'push');
    const metaFiles = (await readdir(logDir)).filter((f) => f.endsWith('.meta'));
    assert.ok(metaFiles.length > 0, 'the run must have been recorded at all');
    for (const f of metaFiles) {
      const meta = JSON.parse(await readFile(join(logDir, f), 'utf8'));
      assert.equal(meta.status, 'error', 'writeLog must record status error — never success');
    }
  });

  it('T3 unverifiable: landing check cannot read the repo — success downgraded, not a silent pass', async () => {
    const nowhere = join(scriptDir, 'not-a-repo');
    await mkdir(nowhere, { recursive: true }); // empty dir — git rev-parse fails
    process.env.PA_RUN_PUSH_LANDING_REPO = nowhere;
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('push-unverifiable.js', PUSH_OK_OUTPUT);
    await createPushSkill('push');

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('push'));

    assert.equal(result.success, false,
      'a push whose landing cannot be verified is NOT a success (the nightly wrapper classes precheck failure as failure)');
    assert.ok((result.error ?? '').includes('push landing unverifiable'), 'the failure names the class');
    assert.equal(card.calls.length, 0, 'no success card for an unverifiable landing');
    await flushLog();
    const entries = await readLogEntries(tempDir);
    assert.ok(entries.find((e) => e.level === 'error' && e.pushLanding === 'unverifiable'),
      'the unverifiable downgrade is logged as an error row');
  });

  it('T4 scope guard: tips differ but skill is push-public — gate does not fire, success stands', async () => {
    const fixture = makeLandingFixture();
    advanceLocal(fixture); // origin behind — would fail if the gate were name-wildcarded
    process.env.PA_RUN_PUSH_LANDING_REPO = fixture.repo;
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('push-public.js', PUSH_OK_OUTPUT);
    await createPushSkill('push-public');

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('push-public'));

    assert.equal(result.success, true,
      'exactly one skill name is gated — push-public (different remote) is untouched');
    assert.equal(result.error, undefined);
    assert.equal(card.calls.length, 1, 'the untouched skill delivers as it always did');
  });

  it('T5 strict_output composes: no verdict marker AND tips differ — strict failure fires, gate does not crash or double-mutate', async () => {
    const fixture = makeLandingFixture();
    advanceLocal(fixture);
    process.env.PA_RUN_PUSH_LANDING_REPO = fixture.repo;
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('push-narration.js', NARRATION_OUTPUT);
    await createPushSkill('push', { strict: true });

    const result = await runCommand('push');

    assert.equal(result.success, false);
    assert.ok((result.error ?? '').includes('strict_output'),
      'the strict_output failure fires on its own (the gate only upgrades honest failures)');
    await flushLog();
    const entries = await readLogEntries(tempDir);
    assert.ok(entries.find((e) => e.strictOutputViolation === true), 'the strict violation row is present');
  });

  it('T6 flow-judge exemption: PA_PUSH_FLOW_JOURNAL set + tips differ — judge run (never pushes) stays successful, no downgrade', async () => {
    const fixture = makeLandingFixture();
    advanceLocal(fixture); // origin behind local — would downgrade without the exemption
    process.env.PA_RUN_PUSH_LANDING_REPO = fixture.repo;
    const prevJournal = process.env.PA_PUSH_FLOW_JOURNAL;
    process.env.PA_PUSH_FLOW_JOURNAL = join(scriptDir, 'journal.json');
    try {
      await createTempSecrets(tempDir, '');
      await configureReportingWorker('push-judge.js', PUSH_OK_OUTPUT);
      await createPushSkill('push');

      const card = cardSpy();
      __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
      const result = await withDeliveryEnabled(() => runCommand('push'));

      assert.equal(result.success, true,
        'the runner owns landing verification in judgment mode — the judge run is not downgraded');
      assert.equal(result.error, undefined);
      await flushLog();
      const entries = await readLogEntries(tempDir);
      assert.equal(entries.find((e) => e.pushLanding !== undefined), undefined,
        'no pushLanding row is logged when the landing check is skipped');
    } finally {
      if (prevJournal === undefined) delete process.env.PA_PUSH_FLOW_JOURNAL;
      else process.env.PA_PUSH_FLOW_JOURNAL = prevJournal;
    }
  });
});

describe('verifyPushLanding (direct, real git fixtures)', () => {
  // Dynamic import so the RED run (pre-src-change tree) still compiles: the
  // export only exists once the gate lands. Bound at test time from the same
  // module the static import above already loads.
  it('tri-state against real git: landed / not-landed / unverifiable', async () => {
    const mod = (await import('../src/commands/run.js')) as any;
    const verifyPushLanding = mod.verifyPushLanding as
      ((repoRoot: string) => 'landed' | 'not-landed' | 'unverifiable');

    const fixture = makeLandingFixture();
    assert.equal(verifyPushLanding(fixture.repo), 'landed', 'origin and local both at commit A — equal tips');

    const localHead = advanceLocal(fixture);
    assert.equal(verifyPushLanding(fixture.repo), 'not-landed');
    assert.notEqual(localHead, fixture.commitA);

    git(['push', 'origin', 'main'], fixture.repo);
    assert.equal(verifyPushLanding(fixture.repo), 'landed', 'equal tips = landed');

    const nowhere = join(scriptDir, 'not-a-repo-2');
    await mkdir(nowhere, { recursive: true });
    assert.equal(verifyPushLanding(nowhere), 'unverifiable', 'no git repo = unverifiable');
  });
});
