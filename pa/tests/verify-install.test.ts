import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Acceptance-probe tests for `pa verify-install` (Wave C WP-C7, spec
// plans/2026-09-17-public-install-package-WAVE-C-SPEC.md §WP-C7). Each case
// gets its OWN temp PA_HOME (coexistence registry, outbox and example skills
// live under it) so no test reads another's state. The IO seam drives the
// health/worker branches deterministically; the skill and restore probes run
// the REAL loadSkill + coexistence engine over REAL fixture skill files —
// the test crosses the real producer/consumer seam, never mocks its own
// fixture shape for those two.
import {
  runVerifyInstall,
  unregisteredChanges,
  USER_FACING_REPORT,
  MIN_WORKER_REPLY_LEN,
  verifyInstallCommand,
  classifyHealthFails,
  type VerifyInstallIo,
} from '../src/commands/verify-install.js';
import {
  list,
  coexistenceRegistryPath,
} from '../src/lib/coexistence.js';
import { DEGRADED_FLOOR_MESSAGE } from '../src/lib/provision.js';

describe('verify-install', () => {
  let paHomeDir: string;
  const savedPaHome = process.env.PA_HOME;
  const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  afterEach(() => {
    if (paHomeDir) rmSync(paHomeDir, { recursive: true, force: true });
    process.env.PA_HOME = savedPaHome;
    for (const [k, v] of Object.entries(savedHome)) {
      if (v === undefined) delete process.env[k as 'HOME'];
      else process.env[k as 'HOME'] = v;
    }
    paHomeDir = undefined as unknown as string;
  });

  function freshHome(): string {
    paHomeDir = mkdtempSync(join(tmpdir(), 'verify-install-'));
    process.env.PA_HOME = paHomeDir;
    // P3: the bus-hooks check reads ~/.claude under HOME; never the real one.
    process.env.HOME = paHomeDir;
    process.env.USERPROFILE = paHomeDir;
    // WP-06 re-pin: an ABSENT channels block now defaults pwa-ON (the
    // telegram-elimination framework contract change, SPEC SS2.3), so the
    // pwa-inbox-lane check arms on a bare fresh home and its seeded-lane WARN
    // would degrade every verdict below. Seed the 0_0 lane row so the tests
    // here exercise THEIR targets (the floor-WARN semantics, the classification
    // fixtures) instead of the unrelated install gap.
    writeFileSync(join(paHomeDir, 'telegram-topic-names.json'),
      JSON.stringify({ '0': { '0': { name: 'Inbox', channel: 'pwa' } } }), 'utf8');
    return paHomeDir;
  }

  // --- KNOWN-BAD FIRST (spec §WP-C7): a NON-REGISTERED config modification
  // must FAIL check 4 before any clean run counts — a check never seen to
  // fail is unverified.
  it('KNOWN-BAD: unregistered config modification FAILS check 4', async () => {
    const home = freshHome();
    const surface = join(home, 'claude-settings.json');
    const original = '{"mcpServers":{"existing":{"command":"user-owned"}}}\n';
    writeFileSync(surface, original, 'utf8');
    // Snapshot holds the pre-edit bytes, but the LIVE file drifted with a key
    // nobody registered — the exact violation class this check exists to see.
    writeFileSync(surface, '{"mcpServers":{"existing":{"command":"user-owned"}},"zz":9}\n', 'utf8');
    mkdirSync(join(home, 'coexistence-snapshots'), { recursive: true });
    writeFileSync(join(home, 'coexistence-snapshots', 'snap.json'), original, 'utf8');
    writeFileSync(coexistenceRegistryPath(), JSON.stringify({
      entries: [{
        id: 'claude-test-surface-keyhash',
        cli: 'claude',
        surface,
        mode: 'registry-restore',
        snapshot: join(home, 'coexistence-snapshots', 'snap.json'),
        addedKeys: ['mcpServers.pa-mcp'],
        timestamp: new Date().toISOString(),
      }],
    }), 'utf8');

    const result = await runVerifyInstall({ runHealth: async () => ({ failCount: 0, detail: 'clean' }) });
    const c4 = result.checks.find((c) => c.id === 'coexistence-untouched');
    assert.equal(c4?.status, 'FAIL', `expected check-4 FAIL, got ${JSON.stringify(c4)}`);
    assert.match(c4!.detail, /added:zz/);
    void home;
  });

  it('registered addedKeys do not count as violations; clean registry passes', async () => {
    freshHome();
    assert.deepEqual(
      unregisteredChanges('{"a":1}', '{"a":1,"mcp":{"pa":1,"child":{"x":2}}}', ['mcp']),
      [],
    );
    // Changed value on an unregistered key IS a violation.
    assert.deepEqual(unregisteredChanges('{"a":1}', '{"a":2}', []), ['changed:a']);
    assert.deepEqual(unregisteredChanges('{"a":1}', '{}', []), ['removed:a']);
    assert.deepEqual(unregisteredChanges('{}', '{"b":1}', []), ['added:b']);
    // Allowed prefix covers leaves beneath the registered key.
    assert.deepEqual(unregisteredChanges('{}', '{"mcp":{"x":{"y":1}}}', ['mcp.x']), []);
    const result = await runVerifyInstall({
      runHealth: async () => ({ failCount: 0, detail: 'clean' }),
      runSkill: async () => ({ output: 'hello' }),
      runWorker: async () => ({ reply: 'reachable, thanks for asking' }),
      outboxDir: () => join(paHomeDir!, 'outbox'),
    });
    const c4 = result.checks.find((c) => c.id === 'coexistence-untouched');
    assert.equal(c4?.status, 'PASS');
  });

  it('degraded floor: no workers → verbatim floor message, WARN, degradedFloor=true, verdict PASS', async () => {
    freshHome();
    const result = await runVerifyInstall({
      runHealth: async () => ({ failCount: 0, detail: 'clean' }),
      runSkill: async () => ({ output: 'hello' }),
      runWorker: async () => null,
      outboxDir: () => join(paHomeDir!, 'outbox'),
    });
    assert.equal(result.degradedFloor, true);
    assert.equal(result.verdict, 'PASS', JSON.stringify(result.checks));
    const c3 = result.checks.find((c) => c.id === 'worker-reply');
    assert.equal(c3?.status, 'WARN');
    assert.equal(c3?.detail, DEGRADED_FLOOR_MESSAGE);
  });

  it('worker reply below the minimum length FAILS; long reply PASSES', async () => {
    freshHome();
    const short = await runVerifyInstall({
      runHealth: async () => ({ failCount: 0, detail: '' }),
      runSkill: async () => ({ output: 'x' }),
      runWorker: async () => ({ reply: 'ok' }),
      outboxDir: () => join(paHomeDir!, 'outbox'),
    });
    assert.equal(short.checks.find((c) => c.id === 'worker-reply')?.status, 'FAIL');
    assert.equal(short.verdict, 'FAIL');

    const long = await runVerifyInstall({
      runHealth: async () => ({ failCount: 0, detail: '' }),
      runSkill: async () => ({ output: 'x' }),
      runWorker: async () => ({ reply: 'a'.repeat(MIN_WORKER_REPLY_LEN) }),
      outboxDir: () => join(paHomeDir!, 'outbox'),
    });
    assert.equal(long.checks.find((c) => c.id === 'worker-reply')?.status, 'PASS');
  });

  it('health FAIL lines drive the health check FAIL', async () => {
    freshHome();
    const result = await runVerifyInstall({
      runHealth: async () => ({ failCount: 2, detail: '2 failed' }),
      runSkill: async () => ({ output: 'x' }),
      runWorker: async () => ({ reply: 'a'.repeat(MIN_WORKER_REPLY_LEN) }),
      outboxDir: () => join(paHomeDir!, 'outbox'),
    });
    assert.equal(result.checks.find((c) => c.id === 'health')?.status, 'FAIL');
    assert.equal(result.verdict, 'FAIL');
  });

  it('REAL skill end-to-end: fixture cmd skill fires through loadSkill and lands a fresh non-empty outbox file', async () => {
    const home = freshHome();
    // The probe runs the EXAMPLE skill (copied to a temp dir), so the fixture
    // lives in an example-skills dir, not the installed skills dir.
    mkdirSync(join(home, 'ex', 'probe-skill'), { recursive: true });
    process.env.PA_EXAMPLE_SKILLS_DIR = join(home, 'ex');
    writeFileSync(join(home, 'ex', 'probe-skill', 'skill.md'), [
      '---',
      'name: probe-skill',
      'cmd: "node -e \\"console.log(\'skill output for verify-install\')\\""',
      'timeout: 60',
      '---',
      '',
      'probe body',
      '',
    ].join('\n'), 'utf8');

    let result;
    try {
      result = await runVerifyInstall({
        skillName: 'probe-skill',
        runHealth: async () => ({ failCount: 0, detail: '' }),
        runWorker: async () => null,
      });
    } finally {
      delete process.env.PA_EXAMPLE_SKILLS_DIR;
    }
    const c2 = result.checks.find((c) => c.id === 'skill-end-to-end');
    assert.equal(c2?.status, 'PASS', JSON.stringify(result.checks));
    assert.match(c2!.detail, /outbox file .* non-empty/);
    // The outbox file exists under the temp PA_HOME with the skill's output.
    const outDir = join(home, 'outbox');
    const files = (await import('fs')).readdirSync(outDir);
    assert.ok(files.length > 0, 'outbox dir has the probe file');
    const body = readFileSync(join(outDir, files[0]!), 'utf8');
    assert.match(body, /skill output for verify-install/);
    void home;
  });

  it('REAL restore round-trip: applyAdditive → restore is byte-identical (check 5)', async () => {
    freshHome();
    const result = await runVerifyInstall({
      runHealth: async () => ({ failCount: 0, detail: '' }),
      runSkill: async () => ({ output: 'x' }),
      runWorker: async () => null,
      outboxDir: () => join(paHomeDir!, 'outbox'),
    });
    const c5 = result.checks.find((c) => c.id === 'restore-proven');
    assert.equal(c5?.status, 'PASS', c5?.detail);
    // The probe file cleaned up after itself; the registry row was spent.
    const rows = await list();
    assert.equal(rows.length, 0);
  });

  it('report lint: the user-facing report has zero J1 jargon findings (check 6)', async () => {
    freshHome();
    const result = await runVerifyInstall({
      runHealth: async () => ({ failCount: 0, detail: '' }),
      runSkill: async () => ({ output: 'x' }),
      runWorker: async () => null,
      outboxDir: () => join(paHomeDir!, 'outbox'),
    });
    const c6 = result.checks.find((c) => c.id === 'report-lint');
    assert.equal(c6?.status, 'PASS', c6?.detail);
    assert.match(USER_FACING_REPORT, /<!-- user-facing -->/);
  });

  it('--json prints exactly the pinned schema once', async () => {
    freshHome();
    const lines: string[] = [];
    const orig = console.log;
    console.log = (m?: unknown) => { lines.push(String(m)); };
    try {
      await verifyInstallCommand('--json --skill x'.split(' '));
    } finally {
      console.log = orig;
    }
    assert.equal(lines.length, 1, `expected one JSON line, got ${lines.length}`);
    const parsed = JSON.parse(lines[0]!);
    assert.deepEqual(Object.keys(parsed).sort(), ['checks', 'degradedFloor', 'verdict']);
    assert.ok(['PASS', 'DEGRADED', 'FAIL'].includes(parsed.verdict));
    assert.equal(typeof parsed.degradedFloor, 'boolean');
    assert.ok(Array.isArray(parsed.checks));
    for (const c of parsed.checks) {
      assert.deepEqual(Object.keys(c).sort(), ['detail', 'id', 'status']);
    }
    const ids = parsed.checks.map((c: any) => c.id);
    for (const id of ['health', 'skill-end-to-end', 'worker-reply', 'coexistence-untouched', 'restore-proven', 'report-lint', 'pii-guard-semantic-off']) {
      assert.ok(ids.includes(id), `missing check id ${id}`);
    }
  });

  // --- DEFECT 1 (install trial 2026-09-18): on a fresh install `pa health`
  // used to print bot-absence FAIL rows and count them hard. Post-WP-12 the
  // bot checks are GONE: `pa health` cannot emit a bot-process/bot-log row,
  // and classifyHealthFails counts every [FAIL] line hard (the D4 mode arms
  // died with the bot). The stdout fixture is the post-WP-12 row set:
  // exactly one hard row (the operator principal) on a bare install.
  it('defect 1: fresh-install health stdout classifies the principal FAIL hard (no bot rows, no mode arms)', async () => {
    freshHome();
    const freshOnly = [
      '',
      'PA Health Check',
      '─'.repeat(50),
      '  [OK]   blackboard      no active locks',
      '  [WARN] conversation-log missing — normal on a fresh install; it is created on the first conversation turn',
      '  [OK]   app-log         no structured log yet',
      '  [OK]   workers         all 0 available',
      '  [OK]   skills          2 skills parsed',
      '  [FAIL] secrets         secrets.env not found at ~/.pa/secrets.env and required key(s) are unset: PA_OPERATOR_USER_ID. Fix: run `pa init` then set the key(s).',
      '  [WARN] last-catchup    no run logs found',
      '  [OK]   disk-logs       0KB',
      '  [WARN] ref-id-logging  no "message sent" logs found in last 100 entries',
      '─'.repeat(50),
      '',
    ].join('\n');
    const r = classifyHealthFails(freshOnly);
    assert.equal(r.failCount, 1, 'the principal FAIL is the only hard row');
    assert.equal(r.expectedWarns, 0, 'no expected-absence arms survive WP-12');
    assert.equal(classifyHealthFails('  [FAIL] workers         all available workers cooling / rate-limited (agy). No active worker ready to take dispatches.\n').failCount, 1);
    assert.equal(classifyHealthFails('  [FAIL] secrets         missing in ~/.pa/secrets.env: OPENAI_API_KEY\n').failCount, 1);
    assert.equal(classifyHealthFails('  [FAIL] secrets         missing in ~/.pa/secrets.env: TELEGRAM_BOT_TOKEN\n').failCount, 1, 'WP-12: the telegram pardon arm is gone — every [FAIL] row is hard');
    assert.equal(classifyHealthFails('  [FAIL] secrets         missing in ~/.pa/secrets.env: PA_OPERATOR_USER_ID\n').failCount, 1);
  });

  // --- skill-end-to-end probe (2026-11-30 fix): the probe runs the REAL example
  // skill (examples/skills/reminders) from a throwaway copy — never the
  // installed live skill, whose cmd on real installs runs a live processor
  // that ignores the probe seed (false FAIL) and could message the operator.
  it('probe passes via the example skill even when the installed reminders skill prints nothing', async () => {
    const home = freshHome();
    const skillDir = join(home, 'skills', 'reminders');
    mkdirSync(skillDir, { recursive: true });
    // Real-world case: installed cmd is a live processor that prints nothing
    // and reads a store elsewhere. It must never be run, nor its store touched.
    writeFileSync(join(skillDir, 'skill.md'), '---\ncmd: "touch LIVE_SKILL_RAN"\ncwd: "${PA_HOME}/skills/reminders"\n---\nlive\n');
    writeFileSync(join(home, 'reminders.json'), '[]', 'utf8');

    const result = await runVerifyInstall({
      skillName: 'reminders',
      runHealth: async () => ({ failCount: 0, detail: '' }),
      runWorker: async () => null,
    });
    const c2 = result.checks.find((c) => c.id === 'skill-end-to-end');
    assert.equal(c2?.status, 'PASS', JSON.stringify(result.checks));
    const { existsSync, readdirSync } = await import('fs');
    assert.ok(!existsSync(join(skillDir, 'LIVE_SKILL_RAN')), 'installed live skill was not run');
    assert.equal(readFileSync(join(home, 'reminders.json'), 'utf8'), '[]', 'live store untouched');
    assert.equal(process.env.PA_HOME, home, 'PA_HOME restored');
    const outDir = join(home, 'outbox');
    const outboxBody = readdirSync(outDir).map((f) => readFileSync(join(outDir, f), 'utf8')).join('\n');
    assert.match(outboxBody, /delivered to outbox/, 'example processor ran on the seeded probe');
  });

  // The check must be able to FAIL: an example skill whose processor produces
  // no output (broken copy path / silent processor) is a FAIL, not a pass.
  it('probe FAILS when the example skill processor produces no output', async () => {
    const home = freshHome();
    // Copy of the real example whose processor is silent (never touch the repo's).
    const exRoot = join(home, 'example-skills');
    const exDir = join(exRoot, 'reminders');
    mkdirSync(exDir, { recursive: true });
    const real = join(__dirname, '..', '..', '..', 'examples', 'skills', 'reminders');
    writeFileSync(join(exDir, 'skill.md'), readFileSync(join(real, 'skill.md'), 'utf8'));
    writeFileSync(join(exDir, 'process_reminders.py'), 'import sys\nsys.exit(0)\n');
    process.env.PA_EXAMPLE_SKILLS_DIR = exRoot;
    try {
      const result = await runVerifyInstall({
        skillName: 'reminders',
        runHealth: async () => ({ failCount: 0, detail: '' }),
        runWorker: async () => null,
      });
      const c2 = result.checks.find((c) => c.id === 'skill-end-to-end');
      assert.equal(c2?.status, 'FAIL', JSON.stringify(result.checks));
      assert.match(c2!.detail, /no output/);
    } finally {
      delete process.env.PA_EXAMPLE_SKILLS_DIR;
    }
  });

  // --- A fresh install has NO example skills copied yet: the real
  // defaultRunSkill → loadSkill throws "not found", and the FAIL detail must
  // name the remediation (examples/skills/<name> + INSTALL.md), not just the
  // cryptic loadSkill error.
  it('missing example skill: not-found FAIL detail names the skill-pack remediation', async () => {
    freshHome();
    const result = await runVerifyInstall({
      skillName: 'no-such-skill-xyz',
      runHealth: async () => ({ failCount: 0, detail: '' }),
      runWorker: async () => null,
      // No runSkill injection: the REAL defaultRunSkill → loadSkill throws.
    });
    const c2 = result.checks.find((c) => c.id === 'skill-end-to-end');
    assert.equal(c2?.status, 'FAIL', JSON.stringify(result.checks));
    assert.match(c2!.detail, /not found/i);
    assert.match(c2!.detail, /examples\/skills\/no-such-skill-xyz/);
    assert.match(c2!.detail, /INSTALL\.md/);
  });

  // A skill that EXISTS but fails to run (e.g. `python: command not found` —
  // Mac leg-1 F2) must NOT get the skill-pack hint: the advice would be wrong.
  it('existing skill run failure: no skill-pack remediation hint', async () => {
    freshHome();
    const result = await runVerifyInstall({
      skillName: 'reminders',
      runHealth: async () => ({ failCount: 0, detail: '' }),
      runSkill: async () => { throw new Error("reminders failed via shell: /bin/sh: python: command not found"); },
      runWorker: async () => null,
    });
    const c2 = result.checks.find((c) => c.id === 'skill-end-to-end');
    assert.equal(c2?.status, 'FAIL', JSON.stringify(result.checks));
    assert.doesNotMatch(c2!.detail, /INSTALL\.md/, JSON.stringify(result.checks));
    assert.match(c2!.detail, /command not found/);
  });

  describe('bus-hooks and bus-receiver checks (P3)', () => {
    const LAUNCHER = '#!/bin/sh\nexit 0\n';
    const RECEIVER = '#!/bin/sh\n# receiver fixture\nexit 0\n';
    const healthy = {
      runHealth: async () => ({ failCount: 0, detail: 'clean' }),
      runSkill: async () => ({ output: 'hello' }),
      runWorker: async () => ({ reply: 'reachable, thanks for asking' }),
    };

    function fixtureRepo(home: string): string {
      const repo = join(home, 'repo');
      mkdirSync(join(repo, 'pa', 'scripts', 'hooks'), { recursive: true });
      writeFileSync(join(repo, 'pa', 'scripts', 'hooks', 'pa-hook.sh'), LAUNCHER, 'utf8');
      writeFileSync(join(repo, 'pa', 'scripts', 'bus-receiver.sh'), RECEIVER, 'utf8');
      return repo;
    }

    async function run(home: string, repo: string) {
      const io: any = {
        ...healthy,
        outboxDir: () => join(home, 'outbox'),
        repoRoot: repo,
        homeDir: join(home, 'fake-home'),
        busSettingsPaths: [join(home, 'fake-home', '.claude', 'settings.json')],
      };
      mkdirSync(join(home, 'fake-home', '.claude'), { recursive: true });
      return runVerifyInstall(io as VerifyInstallIo);
    }

    const find = (r: { checks: Array<{ id: string; status: string; detail: string }> }, id: string) =>
      r.checks.find((c) => c.id === id);

    it('WARN when nothing is installed, and the verdict is not degraded by it', async () => {
      const home = freshHome();
      const r = await run(home, fixtureRepo(home));
      assert.equal(find(r, 'bus-hooks')?.status, 'WARN');
      assert.equal(find(r, 'bus-receiver')?.status, 'WARN');
      assert.notEqual(r.verdict, 'FAIL');
    });

    it('PASS after the installer ran and the receiver copy matches the repo', async () => {
      const home = freshHome();
      const repo = fixtureRepo(home);
      const mod: any = await import('../src/lib/provision.js');
      const settings = join(home, 'fake-home', '.claude', 'settings.json');
      mkdirSync(join(home, 'fake-home', '.claude'), { recursive: true });
      await mod.installBusHooks({ repoRoot: repo, paHomeDir: home, homeDir: join(home, 'fake-home'), settingsPaths: [settings] });
      mkdirSync(join(home, 'bus', 'bin'), { recursive: true });
      writeFileSync(join(home, 'bus', 'bin', 'bus-receiver.sh'), RECEIVER, 'utf8');
      const r = await run(home, repo);
      assert.equal(find(r, 'bus-hooks')?.status, 'PASS', JSON.stringify(find(r, 'bus-hooks')));
      assert.equal(find(r, 'bus-receiver')?.status, 'PASS', JSON.stringify(find(r, 'bus-receiver')));
    });

    it('FAIL when the installed launcher differs from the repo copy', async () => {
      const home = freshHome();
      const repo = fixtureRepo(home);
      const mod: any = await import('../src/lib/provision.js');
      const settings = join(home, 'fake-home', '.claude', 'settings.json');
      mkdirSync(join(home, 'fake-home', '.claude'), { recursive: true });
      await mod.installBusHooks({ repoRoot: repo, paHomeDir: home, homeDir: join(home, 'fake-home'), settingsPaths: [settings] });
      writeFileSync(join(home, 'fake-home', '.claude', 'hooks', 'pa-hook.sh'), '# drifted\n', 'utf8');
      const r = await run(home, repo);
      assert.equal(find(r, 'bus-hooks')?.status, 'FAIL');
      assert.equal(r.verdict, 'FAIL');
    });

    it('FAIL (R7) when the installed receiver differs from the repo copy', async () => {
      const home = freshHome();
      const repo = fixtureRepo(home);
      mkdirSync(join(home, 'bus', 'bin'), { recursive: true });
      writeFileSync(join(home, 'bus', 'bin', 'bus-receiver.sh'), '#!/bin/sh\n# stale\n', 'utf8');
      const r = await run(home, repo);
      const c = find(r, 'bus-receiver');
      assert.equal(c?.status, 'FAIL');
      assert.equal(r.verdict, 'FAIL');
    });
  });

});
