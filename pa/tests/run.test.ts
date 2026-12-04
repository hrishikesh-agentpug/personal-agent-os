import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempSkill, createTempConfig, createTempSecrets, cleanup } from './helpers.js';
import { runCommand, isSilentNoOp, stripKeyboardEnvelope, buildOperatorArgsBlock, exitCodeForCommandResult, PA_RUNTIME_BLOCK, __runDeliveryTestOpts } from '../src/commands/run.js';
import type { CardInput, DeliveryCallOpts } from '../src/lib/operator-output.js';
import { writeFile, mkdir, readFile, readdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

// Several tests below write a live-looking TELEGRAM_BOT_TOKEN into their temp
// secrets.env, and handleSkillResult's failure path calls notifyUser with an
// explicit `topic` override that bypasses notify.ts's empty-chat-id guard.
// `npm test` sets this flag globally via tests/test-env-setup.ts (--require),
// but a bare `node --test dist/tests/*.test.js` does NOT — without it those
// tests would fire REAL outbound Telegram sends. Set at module scope and NEVER
// restored: those notifyUser calls are fire-and-forget, so unsetting the flag in
// a test's finally() would race the in-flight promises straight onto the network.
process.env.PA_NOTIFY_DISABLED = '1';

let tempDir: string;
let scriptDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  scriptDir = join(tmpdir(), `pa-test-run-scripts-${Date.now()}`);
  await mkdir(scriptDir, { recursive: true });
  __runDeliveryTestOpts.opts = undefined;
});

afterEach(async () => {
  __runDeliveryTestOpts.opts = undefined;
  await cleanup(tempDir);
  const { rm } = await import('fs/promises');
  try { await rm(scriptDir, { recursive: true, force: true }); } catch {}
});

/** Transport spies for the operator_output delivery arm (WP-04): the delivery
 *  rides deliverOperatorOutput's pwa card leg, so tests inject a cardSpy.
 *  (WP-06: the former telegramSpy died with the telegram arm.) */
interface CardCall {
  card: CardInput;
  opts: { repoRoot: string; paHomeDir?: string; refId?: string };
}
function cardSpy(result: { ok: boolean; taskId?: string; cardRefId?: string; reason?: 'duplicate-deliverable' | 'card-failed'; detail?: string } = { ok: true, taskId: 'vi-test12345678' }): {
  calls: CardCall[];
  called: Promise<void>;
  fn: NonNullable<DeliveryCallOpts['cardFn']>;
} {
  const calls: CardCall[] = [];
  let resolveCalled!: () => void;
  const called = new Promise<void>((resolve) => { resolveCalled = resolve; });
  const fn = (async (card: CardInput, opts: CardCall['opts']) => {
    calls.push({ card, opts });
    resolveCalled();
    return result;
  }) as NonNullable<DeliveryCallOpts['cardFn']>;
  return { calls, called, fn };
}

/** channels block for the temp config.yaml — the operator_output destination is
 *  the default pwa conversation from config (WP-04 contract). */
const PWA_CHANNELS = {
  channels: {
    default_mint_channel: 'pwa',
    pwa: { enabled: true, default_conversation: '0_1' },
  },
};

async function writeScript(name: string, code: string): Promise<string> {
  const path = join(scriptDir, name);
  await writeFile(path, code, 'utf8');
  return path;
}

describe('runCommand', () => {
  it('injects triggers from other skills when inject_triggers is true', async () => {
    await createTempSkill(tempDir, 'other-skill', [
      '---',
      'trigger_description: "Trigger when bill mentioned"',
      '---',
      'other prompt',
    ].join('\n'));

    // Script that reads the prompt file if @path is provided
    const echoScript = await writeScript('echo.js', `
      const fs = require('fs');
      let arg = process.argv[2];
      if (arg.startsWith('@')) {
        process.stdout.write(fs.readFileSync(arg.slice(1), 'utf8'));
      } else {
        process.stdout.write(arg);
      }
    `);
    
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [echoScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);

    await createTempSkill(tempDir, 'main-skill', [
      '---',
      'inject_triggers: true',
      '---',
      'main prompt',
    ].join('\n'));

    await runCommand('main-skill');
    
    const logDir = join(tempDir, 'logs', 'main-skill');
    const files = await readdir(logDir);
    const logFile = files.find(f => f.endsWith('.log'));
    
    assert.ok(logFile, 'Log file should exist');
    const output = await readFile(join(logDir, logFile), 'utf8');
    assert.ok(output.includes('Trigger System: Available Skills'), 'Should include trigger system header');
    assert.ok(output.includes('[other-skill] Trigger when bill mentioned'), 'Should include other skill trigger');
  });

  it('a protected skill with a trigger_description is absent from the injected catalog', async () => {
    // PROTECTED_SKILLS (commit/push/...) are human-command-only — a skill roster
    // offered to a worker for [pa run ...] triggering must never name them.
    await createTempSkill(tempDir, 'commit', [
      '---',
      'trigger_description: "Trigger when commits are requested"',
      '---',
      'commit prompt',
    ].join('\n'));
    await createTempSkill(tempDir, 'visible-skill', [
      '---',
      'trigger_description: "Trigger when reports are requested"',
      '---',
      'visible prompt',
    ].join('\n'));

    const echoScript = await writeScript('echo2.js', `
      const fs = require('fs');
      let arg = process.argv[2];
      if (arg.startsWith('@')) {
        process.stdout.write(fs.readFileSync(arg.slice(1), 'utf8'));
      } else {
        process.stdout.write(arg);
      }
    `);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [echoScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);
    await createTempSkill(tempDir, 'main-skill', [
      '---',
      'inject_triggers: true',
      '---',
      'main prompt',
    ].join('\n'));

    await runCommand('main-skill');

    const logDir = join(tempDir, 'logs', 'main-skill');
    const files = await readdir(logDir);
    const logFile = files.find(f => f.endsWith('.log'));
    assert.ok(logFile, 'Log file should exist');
    const output = await readFile(join(logDir, logFile), 'utf8');
    assert.ok(output.includes('Trigger System: Available Skills'), 'Should include trigger system header');
    assert.ok(output.includes('[visible-skill] Trigger when reports are requested'), 'unprotected skill is listed');
    assert.ok(!output.includes('[commit]'), 'protected skill must never reach the worker-facing catalog');
  });

  it('automatically executes triggered skills without recursion', async () => {
    // 1. Create a skill that will be triggered
    await createTempSkill(tempDir, 'triggered-skill', [
      '---',
      '---',
      'triggered prompt',
    ].join('\n'));

    // 2. Create a script that ONLY triggers if the prompt contains "main prompt"
    const triggerOutputScript = await writeScript('trigger.js', `
      const fs = require('fs');
      let arg = process.argv[2];
      let prompt = arg.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg;
      
      if (prompt.includes('main prompt')) {
        process.stdout.write("Some output\\n[pa run triggered-skill]\\nMore output");
      } else {
        process.stdout.write("TRIGGERED_SUCCESS");
      }
    `);
    
    await createTempConfig(tempDir, [
      { 
        name: 'w1', 
        command: 'node', 
        args: [triggerOutputScript, '{prompt}'],
        check: 'echo ok', 
        priority: 1 
      }
    ]);

    await createTempSkill(tempDir, 'main-skill', [
      '---',
      '---',
      'main prompt',
    ].join('\n'));

    // Execute
    await runCommand('main-skill');

    const mainLogDir = join(tempDir, 'logs', 'main-skill');
    const mainFiles = await readdir(mainLogDir);
    assert.ok(mainFiles.some(f => f.endsWith('.log')), 'Main skill log should exist');

    const triggeredLogDir = join(tempDir, 'logs', 'triggered-skill');
    const triggeredFiles = await readdir(triggeredLogDir);
    const triggeredLog = triggeredFiles.find(f => f.endsWith('.log'));
    assert.ok(triggeredLog, 'Triggered skill log should exist');
    
    const triggeredContent = await readFile(join(triggeredLogDir, triggeredLog), 'utf8');
    assert.equal(triggeredContent, 'TRIGGERED_SUCCESS', 'Triggered skill should have run correctly');
  });

  it('passes extra arguments through to the worker', async () => {
    // AI-187 follow-up (2026-09-10): extraArgs after `--` are bridged into the
    // PROMPT for LLM-worker skills (agy exits 2 on any positional argument —
    // riding both the prompt AND the worker argv was the bug), while
    // frontmatter-declared worker_args are real worker CLI flags and still
    // ride the argv. The script reports the worker-argv tail (everything
    // after the substituted prompt-file arg) separately from the prompt
    // file's own content so both halves of the contract are checkable.
    const argEchoScript = await writeScript('arg-echo.js', `
      const fs = require('fs');
      const rawArgs = process.argv.slice(2);
      const promptArg = rawArgs[0] || '';
      const promptContent = promptArg.startsWith('@') ? fs.readFileSync(promptArg.slice(1), 'utf8') : promptArg;
      const argvTail = rawArgs.slice(1);
      process.stdout.write('ARGV:' + argvTail.join(' ') + '\\nPROMPT:' + promptContent);
    `);

    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [argEchoScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);

    await createTempSkill(tempDir, 'arg-skill', [
      '---',
      'worker_args:',
      '  - --worker-flag',
      '---',
      'prompt',
    ].join('\n'));

    await runCommand('arg-skill', ['--flag1', 'val1']);

    const logDir = join(tempDir, 'logs', 'arg-skill');
    const files = await readdir(logDir);
    const logFile = files.find(f => f.endsWith('.log'));
    const output = await readFile(join(logDir, logFile!), 'utf8');

    const [argvLine, promptSection] = output.split('\nPROMPT:');
    const argv = argvLine.replace('ARGV:', '');

    // extraArgs must NOT ride the worker argv; declared worker_args still do.
    assert.equal(argv, '--worker-flag', 'only declared worker_args should reach the worker argv');
    assert.ok(!argv.includes('--flag1') && !argv.includes('val1'), 'extraArgs must not ride the worker argv');

    // extraArgs must instead be bridged into the prompt as the operator-arguments block.
    assert.equal(promptSection, 'prompt' + buildOperatorArgsBlock('--flag1\nval1') + '\n\n## PA runtime (this run)\n' + PA_RUNTIME_BLOCK, 'extraArgs must be bridged into the prompt');
  });

  it('supports triggers with their own extra arguments', async () => {
    // 1. Skill B declares its own worker_args, distinct from the trigger's extra arg.
    await createTempSkill(tempDir, 'skill-b', [
      '---',
      'worker_args:',
      '  - --worker-flag-b',
      '---',
      'prompt b',
    ].join('\n'));

    // 2. Skill A triggers Skill B with an argument. AI-187 follow-up
    // (2026-09-10): the triggered dispatch's extra arg must bridge into
    // skill-b's PROMPT only, never ride skill-b's worker argv (agy exits 2 on
    // any positional argument) — worker_args still ride the argv.
    const triggerWithArgsScript = await writeScript('trigger-args.js', `
      const fs = require('fs');
      const rawArgs = process.argv.slice(2);
      const promptArg = rawArgs[0] || '';
      const promptContent = promptArg.startsWith('@') ? fs.readFileSync(promptArg.slice(1), 'utf8') : promptArg;
      const argvTail = rawArgs.slice(1);

      if (promptContent.includes('trigger me')) {
        process.stdout.write("triggering\\n[pa run skill-b --flag-for-b]");
      } else {
        // This runs for skill-b
        process.stdout.write('ARGV:' + argvTail.join(' ') + '\\nPROMPT:' + promptContent);
      }
    `);

    await createTempConfig(tempDir, [
      {
        name: 'w1',
        command: 'node',
        args: [triggerWithArgsScript, '{prompt}'],
        check: 'echo ok',
        priority: 1
      }
    ]);

    await createTempSkill(tempDir, 'skill-a', 'trigger me');

    // Execute
    await runCommand('skill-a');

    const bLogDir = join(tempDir, 'logs', 'skill-b');
    const bFiles = await readdir(bLogDir);
    const bLog = bFiles.find(f => f.endsWith('.log'));
    assert.ok(bLog, 'Skill B log should exist');

    const bContent = await readFile(join(bLogDir, bLog), 'utf8');
    const [argvLine, promptSection] = bContent.split('\nPROMPT:');
    const argv = argvLine.replace('ARGV:', '');

    assert.equal(argv, '--worker-flag-b', "only declared worker_args should reach skill-b's worker argv");
    assert.ok(!argv.includes('--flag-for-b'), "the trigger's extra arg must not ride skill-b's worker argv");
    assert.equal(promptSection, 'prompt b' + buildOperatorArgsBlock('--flag-for-b') + '\n\n## PA runtime (this run)\n' + PA_RUNTIME_BLOCK, "the trigger's extra arg must be bridged into skill-b's prompt");
  });
});

// ---------------------------------------------------------------------------
// Silent no-op detection: a skill declaring operator_output that exits 0 with
// empty stdout used to be recorded 'success' while delivering nothing (audit
// 2026-07-16..21: oracle wrote a 0-byte log after 436s, status success).
// ---------------------------------------------------------------------------

const OPERATOR_FRONTMATTER = [
  'operator_output: true',
].join('\n');

/** Read the single run's .meta for a skill out of the temp PA_HOME. */
async function readRunMeta(dir: string, skillName: string): Promise<any> {
  const logDir = join(dir, 'logs', skillName);
  const files = await readdir(logDir);
  const metaFile = files.find((f) => f.endsWith('.meta'));
  assert.ok(metaFile, `Meta file should exist for ${skillName}`);
  return JSON.parse(await readFile(join(logDir, metaFile!), 'utf8'));
}

async function readLatestPointer(dir: string, skillName: string): Promise<any> {
  return JSON.parse(await readFile(join(dir, 'logs', skillName, 'latest.json'), 'utf8'));
}

describe('isSilentNoOp', () => {
  it('is true for empty output when operator_output is declared', () => {
    assert.equal(isSilentNoOp(true, '', true), true);
  });

  it('treats whitespace-only output as empty', () => {
    assert.equal(isSilentNoOp(true, '   \n\t\r\n  ', true), true);
    assert.equal(isSilentNoOp(true, undefined, true), true);
  });

  it('SCOPE GUARD: is false for empty output when operator_output is NOT declared', () => {
    // This is the `reminders` case — cron "* * * * *", 1440 runs/day, no output
    // by design. Flipping this assertion manufactures a daily 1440-failure storm.
    assert.equal(isSilentNoOp(true, '', undefined), false);
    assert.equal(isSilentNoOp(true, '', false), false);
    assert.equal(isSilentNoOp(true, '   ', undefined), false);
  });

  it('is false when the run already failed (nothing to reclassify)', () => {
    assert.equal(isSilentNoOp(false, '', true), false);
  });

  it('is false for any non-empty output, including the NO_OUTPUT sentinel', () => {
    assert.equal(isSilentNoOp(true, 'NO_OUTPUT', true), false);
    assert.equal(isSilentNoOp(true, 'real report', true), false);
  });
});

/** W3 WP-6 (spec §7 amendment): clears the module-scope PA_NOTIFY_DISABLED='1'
 *  safety flag for the duration of ONE delivery-arm exercise. The demux's flag
 *  gate sits in front of every transport, so without this the delivery tests
 *  below prove 'disabled', never the injected card transport they were written
 *  for. The flag is restored BEFORE the assertions run (not in afterEach): the
 *  failure path's fire-and-forget notifyUser calls reach their own
 *  PA_NOTIFY_DISABLED check only after real fs I/O, by which point the flag is
 *  already '1' again — they stay muted deterministically, exactly as before the
 *  demux existed. */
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

/** A cmd worker that writes `stdout` verbatim (JSON.stringify'd into the script
 *  source, so arbitrary envelope payloads need no hand-escaping). Configured
 *  WITH the pwa channels block — the operator_output delivery needs a default
 *  pwa conversation to deliver to. */
async function configureOutputWorker(name: string, stdout: string): Promise<void> {
  const script = await writeScript(name, `process.stdout.write(${JSON.stringify(stdout)});`);
  await createTempConfig(tempDir, [
    { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
  ], PWA_CHANNELS);
}

function keyboardEnvelope(buttons: Array<{ text: string; callback_data: string }>): string {
  return `[PA_KEYBOARD]: ${JSON.stringify({ buttons })}`;
}

describe('runCommand — silent no-op detection', () => {
  async function configureSilentWorker(): Promise<void> {
    const silentScript = await writeScript('silent.js', 'process.exit(0);');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [silentScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
  }

  it('records an empty-output run as error when the skill declares operator_output', async () => {
    // secrets.env is deliberately EMPTY (same convention as run-silent-sites.test.ts):
    // this test's failure path calls notifyUser, and with a live-looking token
    // written here a bare `node --test dist/tests/*.test.js` (no --require
    // test-env-setup, so no PA_NOTIFY_DISABLED) could fire a REAL outbound send.
    await createTempSecrets(tempDir, '');
    await configureSilentWorker();
    await createTempSkill(tempDir, 'silent-op-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const result = await runCommand('silent-op-skill');

    // Asserted on the persisted verdict rather than on a fetch count: the
    // notifyUser call in handleSkillResult is fire-and-forget, so a
    // stub.calls.length assertion taken the instant runCommand resolves races
    // it and passes only because PA_NOTIFY_DISABLED happens to short-circuit
    // first. result/meta are written before runCommand returns — deterministic.
    assert.equal(result.success, false, 'empty output + operator_output must be a failure');
    assert.ok((result.error ?? '').includes('silent no-op'), 'error should name the silent no-op');
    const meta = await readRunMeta(tempDir, 'silent-op-skill');
    assert.equal(meta.status, 'error');
    assert.ok((meta.error ?? '').includes('silent no-op'), 'the meta must carry the reason');
  });

  it('feeds the silent no-op into consecutiveFailures (AI-098 backoff input)', async () => {
    await createTempSecrets(tempDir, '');
    await configureSilentWorker();
    await createTempSkill(tempDir, 'silent-backoff-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    await runCommand('silent-backoff-skill');

    const pointer = await readLatestPointer(tempDir, 'silent-backoff-skill');
    assert.equal(pointer.consecutiveFailures, 1, 'a silent no-op must count as a consecutive failure');
    assert.equal(pointer.latestSuccess, undefined, 'it must not be recorded as the latest success');
  });

  it('REGRESSION GUARD (reminders): empty output WITHOUT operator_output stays success', async () => {
    // `reminders` runs on "* * * * *" and legitimately produces no output on
    // almost every run. If this test ever fails, the operator_output scope guard
    // in isSilentNoOp has been widened and the scheduler is about to record
    // ~1440 bogus failures per day.
    await createTempSecrets(tempDir, '');
    await configureSilentWorker();
    await createTempSkill(tempDir, 'silent-plain-skill', ['---', '---', 'prompt'].join('\n'));

    const result = await runCommand('silent-plain-skill');

    assert.equal(result.success, true, 'a skill with no operator_output may be silent');
    const meta = await readRunMeta(tempDir, 'silent-plain-skill');
    assert.equal(meta.status, 'success');
    const pointer = await readLatestPointer(tempDir, 'silent-plain-skill');
    assert.equal(pointer.consecutiveFailures, 0);
  });

  it('treats whitespace-only output as empty for an operator_output skill', async () => {
    await createTempSecrets(tempDir, '');
    const wsScript = await writeScript('ws.js', 'process.stdout.write("  \\n\\t \\n ");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [wsScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await createTempSkill(tempDir, 'ws-op-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const result = await runCommand('ws-op-skill');

    assert.equal(result.success, false);
    const meta = await readRunMeta(tempDir, 'ws-op-skill');
    assert.equal(meta.status, 'error');
  });

  it('NO_OUTPUT sentinel stays a success and still suppresses the card delivery', async () => {
    await createTempSecrets(tempDir, '');
    const sentinelScript = await writeScript('sentinel.js', 'process.stdout.write("NO_OUTPUT");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [sentinelScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ], PWA_CHANNELS);
    await createTempSkill(tempDir, 'sentinel-op-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await runCommand('sentinel-op-skill');

    assert.equal(result.success, true, 'the sentinel is the designed escape hatch — not a failure');
    const meta = await readRunMeta(tempDir, 'sentinel-op-skill');
    assert.equal(meta.status, 'success');
    assert.equal(card.calls.length, 0, 'the sentinel must suppress delivery');
  });

  it('leaves a normal operator_output run untouched (success + card delivered)', async () => {
    await createTempSecrets(tempDir, '');
    const reportScript = await writeScript('report.js', 'process.stdout.write("Daily briefing: all good");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [reportScript], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ], PWA_CHANNELS);
    await createTempSkill(tempDir, 'normal-op-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };
    const result = await withDeliveryEnabled(() => runCommand('normal-op-skill'));

    assert.equal(result.success, true);
    assert.equal(result.output, 'Daily briefing: all good');
    const meta = await readRunMeta(tempDir, 'normal-op-skill');
    assert.equal(meta.status, 'success');
    assert.equal(card.calls.length, 1, 'a real report should be delivered exactly once');
    assert.equal(card.calls[0].card.body, 'Daily briefing: all good', 'the card body is the skill stdout');
    assert.equal(card.calls[0].card.skill, 'normal-op-skill', 'the card --skill is the skill name');
    assert.equal(card.calls[0].card.quiet, true, 'skill deliveries are quiet cards');
  });
});

describe('runCommand — COMMIT-DEFERRED marker (AI-255 B1)', () => {
  /** A worker whose whole reply is the claims-gate defer marker, exit 0. */
  async function configureDeferWorker(): Promise<void> {
    const script = await writeScript('defer.js',
      'process.stdout.write("survey done\\nCOMMIT-DEFERRED: docs/a.md held by \\"other-session\\" until 2099-01-01\\n");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
  }

  it('a successful run whose output carries the marker downgrades to exitCode 2', async () => {
    await createTempSecrets(tempDir, '');
    await configureDeferWorker();
    await createTempSkill(tempDir, 'deferred-skill', ['---', '---', 'prompt'].join('\n'));

    const result = await runCommand('deferred-skill');

    assert.equal(result.success, false, 'a gated commit must not read as success');
    assert.equal(result.exitCode, 2, 'the marker pins the distinct deferred code');
    assert.equal(exitCodeForCommandResult(result), 2, 'the process exit is the marker code, not 1');
    assert.ok((result.error ?? '').includes('COMMIT-DEFERRED:'), 'error carries the marker line');
    const meta = await readRunMeta(tempDir, 'deferred-skill');
    assert.equal(meta.status, 'error');
  });

  it('a marker mention that is NOT on its own line does not downgrade', async () => {
    const script = await writeScript('prose.js',
      'process.stdout.write("The marker COMMIT-DEFERRED: would be emitted if gated; nothing was.\\n");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await createTempSecrets(tempDir, '');
    await createTempSkill(tempDir, 'prose-skill', ['---', '---', 'prompt'].join('\n'));

    const result = await runCommand('prose-skill');

    assert.equal(result.success, true, 'prose about the marker is not the marker');
    assert.equal(exitCodeForCommandResult(result), 0);
  });

  it('PA_SESSION in the runner env reaches the worker (the git-guard identity path)', async () => {
    const prior = process.env.PA_SESSION;
    process.env.PA_SESSION = 'session-under-test';
    try {
      const script = await writeScript('env-echo.js',
        'process.stdout.write(`PA_SESSION=${process.env.PA_SESSION ?? ""}`);');
      await createTempConfig(tempDir, [
        { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
      ]);
      await createTempSecrets(tempDir, '');
      await createTempSkill(tempDir, 'env-skill', ['---', '---', 'prompt'].join('\n'));

      const result = await runCommand('env-skill');

      assert.ok(result.success);
      assert.ok((result.output ?? '').includes('PA_SESSION=session-under-test'),
        'the dispatch env must carry the session label through to the worker');
    } finally {
      if (prior === undefined) delete process.env.PA_SESSION; else process.env.PA_SESSION = prior;
    }
  });
});

describe('runCommand — rejected operator_output card delivery', () => {
  /** A worker that emits a real report — the delivery, not the run, is what fails. */
  async function configureReportingWorker(name: string): Promise<void> {
    const script = await writeScript(name, 'process.stdout.write("Daily briefing: all good");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ], PWA_CHANNELS);
  }

  it('records a card-transport-rejected delivery as a failed run', async () => {
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('reject-card.js');
    await createTempSkill(tempDir, 'rejected-op-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy({ ok: false, reason: 'card-failed', detail: 'task_complete.py exited 2' });
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('rejected-op-skill'));

    assert.equal(card.calls.length, 1, 'the delivery should have been attempted exactly once');
    assert.equal(result.success, false, 'a rejected delivery must not be recorded as success');
    assert.ok((result.error ?? '').includes('Operator delivery failed'), 'error should name the delivery failure');
    assert.ok((result.error ?? '').includes('send-failed'), 'error should carry the demux reason');

    const meta = await readRunMeta(tempDir, 'rejected-op-skill');
    assert.equal(meta.status, 'error', 'the persisted meta must reflect the undelivered run');
    assert.ok((meta.error ?? '').includes('Operator delivery failed'), 'the meta must carry the reason');
  });

  it('feeds a rejected delivery into consecutiveFailures (AI-098 backoff input)', async () => {
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('reject-backoff.js');
    await createTempSkill(tempDir, 'rejected-backoff-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy({ ok: false, reason: 'card-failed', detail: 'writer hung' });
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    await withDeliveryEnabled(() => runCommand('rejected-backoff-skill'));

    const pointer = await readLatestPointer(tempDir, 'rejected-backoff-skill');
    assert.equal(pointer.consecutiveFailures, 1, 'an undelivered run must count as a consecutive failure');
    assert.equal(pointer.latestSuccess, undefined, 'it must not be recorded as the latest success');
  });

  it('records a throwing card transport as a failed run', async () => {
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('reject-throw.js');
    await createTempSkill(tempDir, 'throw-op-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy({ ok: false, reason: 'card-failed', detail: 'subprocess timed out after 60000ms' });
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('throw-op-skill'));

    assert.equal(result.success, false);
    assert.ok((result.error ?? '').includes('Operator delivery failed'), 'error should name the delivery failure');
    const meta = await readRunMeta(tempDir, 'throw-op-skill');
    assert.equal(meta.status, 'error');
  });

  it('records a missing default pwa conversation as a failed run (no-conversation)', async () => {
    // No channels config anywhere: the demux's destination resolution finds no
    // key (no explicit conversation, empty env family, no channel defaults) and
    // reports 'no-conversation' — the operator_output contract's loud-failure
    // shape when the deployment has no pwa inbox configured.
    await createTempSecrets(tempDir, '');
    const script = await writeScript('reject-nochan.js', 'process.stdout.write("Daily briefing: all good");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await createTempSkill(tempDir, 'nochan-op-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = {
      cardFn: card.fn,
      loadConfigFn: async () => undefined,
      readSecretsFn: async () => ({}),
      paHomeDir: tempDir,
    };
    const result = await withDeliveryEnabled(() => runCommand('nochan-op-skill'));

    assert.equal(card.calls.length, 0, 'no destination means the card transport never fires');
    assert.equal(result.success, false);
    assert.ok((result.error ?? '').includes('no-conversation'), 'error should name the unresolvable destination');
    const meta = await readRunMeta(tempDir, 'nochan-op-skill');
    assert.equal(meta.status, 'error');
    const pointer = await readLatestPointer(tempDir, 'nochan-op-skill');
    assert.equal(pointer.consecutiveFailures, 1);
  });

  it('SCOPE GUARD: a delivered run is still a success (no false delivery failures)', async () => {
    // The mirror of the above: if this ever fails, every operator_output skill in
    // the system has just started recording failures on healthy runs.
    await createTempSecrets(tempDir, '');
    await configureReportingWorker('accept-ok.js');
    await createTempSkill(tempDir, 'delivered-op-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('delivered-op-skill'));

    assert.equal(result.success, true);
    assert.equal(card.calls.length, 1);
    const meta = await readRunMeta(tempDir, 'delivered-op-skill');
    assert.equal(meta.status, 'success');
    const pointer = await readLatestPointer(tempDir, 'delivered-op-skill');
    assert.equal(pointer.consecutiveFailures, 0);
  });

  it('a skill with NO operator_output is never affected by delivery outcomes', async () => {
    // Delivery only exists for operator_output skills; a plain skill must not be
    // reclassified by anything in this path.
    await createTempSecrets(tempDir, '');
    const script = await writeScript('plain-ok.js', 'process.stdout.write("Daily briefing: all good");');
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [script], check: 'echo ok', priority: 1, rate_limit_patterns: [] },
    ]);
    await createTempSkill(tempDir, 'plain-skill', ['---', '---', 'prompt'].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await runCommand('plain-skill');

    assert.equal(card.calls.length, 0, 'no operator_output means no delivery attempt');
    assert.equal(result.success, true);
    const meta = await readRunMeta(tempDir, 'plain-skill');
    assert.equal(meta.status, 'success');
  });
});

// ---------------------------------------------------------------------------
// [PA_KEYBOARD] envelope — RETIRED (wave kbtn, 2026-11-18; the telegram bot was
// excised 2026-11-15). `pa run` keeps the stripper in STRIP-ONLY form as text
// hygiene: any legacy `[PA_KEYBOARD]: {...}` line is stripped from the delivered
// card body with one console.warn (so a still-emitting stale script is
// discoverable) and the run NEVER fails. There is no button grammar anymore —
// a stripped envelope reaches no card, ever.
// ---------------------------------------------------------------------------

describe('runCommand — [PA_KEYBOARD] envelope', () => {
  const OK_BUTTONS = [{ text: 'Run again', callback_data: 'sk:run:fitness-form-check' }];

  it('envelope stripped from the delivered card body', async () => {
    await createTempSecrets(tempDir, '');
    await configureOutputWorker('kb-strip.js', `Daily briefing: all good\n${keyboardEnvelope(OK_BUTTONS)}`);
    await createTempSkill(tempDir, 'kb-strip-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await withDeliveryEnabled(() => runCommand('kb-strip-skill'));

    assert.equal(result.success, true, 'the envelope must not disturb the run verdict');
    assert.equal(card.calls.length, 1);
    const text = String(card.calls[0].card.body);
    assert.ok(!text.includes('PA_KEYBOARD'), 'the envelope marker must never reach the card body');
    assert.ok(!text.includes('callback_data'), 'the raw envelope JSON must never reach the card body');
    assert.ok(text.includes('Daily briefing'), 'the clean text is still delivered');
  });

  it('any payload strips the envelope and warns — never fails the run', async () => {
    await createTempSecrets(tempDir, '');
    await configureOutputWorker(
      'kb-bad.js',
      `Daily briefing: all good\n${keyboardEnvelope([{ text: 'Do it', callback_data: 'made-up-button' }])}`,
    );
    await createTempSkill(tempDir, 'kb-bad-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy();
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };
    let result;
    try {
      __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
      result = await withDeliveryEnabled(() => runCommand('kb-bad-skill'));
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(result.success, true, 'a retired envelope must NEVER fail the run');
    assert.equal(card.calls.length, 1, 'the TEXT is still delivered');
    assert.ok(!String(card.calls[0].card.body).includes('PA_KEYBOARD'), 'the envelope line is stripped from the body');
    assert.ok(!String(card.calls[0].card.body).includes('callback_data'), 'the raw envelope JSON must never reach the card body');
    assert.ok(
      warns.some((w) => w.includes('ignoring retired') && w.includes('PA_KEYBOARD')),
      'the strip must be warned so a still-emitting stale script is discoverable',
    );
  });

  it('NO_OUTPUT sentinel after the envelope still suppresses the delivery', async () => {
    // §3.4 ordering: the envelope is stripped FIRST, then the sentinel check
    // applies to the remainder — a keyboard on a suppressed delivery is a
    // contradictory request and is dropped with it.
    await createTempSecrets(tempDir, '');
    await configureOutputWorker('kb-noop.js', `Some report\n${keyboardEnvelope(OK_BUTTONS)}\nNO_OUTPUT`);
    await createTempSkill(tempDir, 'kb-noop-skill', ['---', OPERATOR_FRONTMATTER, '---', 'prompt'].join('\n'));

    const card = cardSpy();
    __runDeliveryTestOpts.opts = { cardFn: card.fn, readSecretsFn: async () => ({}), paHomeDir: tempDir };
    const result = await runCommand('kb-noop-skill');

    assert.equal(result.success, true, 'the sentinel stays the designed escape hatch');
    assert.equal(card.calls.length, 0, 'nothing delivers — envelope included');
  });
});

describe('stripKeyboardEnvelope', () => {
  // Strip-only text hygiene: every legacy payload (valid JSON, invalid JSON,
  // non-JSON) strips identically, and NO keyboard member is ever returned.

  it('returns the output unchanged when no marker is present', () => {
    const out = 'plain output\nmultiple lines\nNO_OUTPUT';
    assert.deepEqual(stripKeyboardEnvelope(out, 'any-skill'), { text: out });
  });

  it('strips a non-JSON payload (parseMetadata parity)', () => {
    const res = stripKeyboardEnvelope('Report\n[PA_KEYBOARD]: not-json', 'any-skill');
    assert.deepEqual(res, { text: 'Report' });
    assert.ok(!('keyboard' in res), 'no keyboard member is ever returned');
  });

  it('strips a whole-output marker line (startsWith form)', () => {
    const out = `[PA_KEYBOARD]: ${JSON.stringify({ buttons: [{ text: 'Go', callback_data: 'cf:y' }] })}`;
    const res = stripKeyboardEnvelope(out, 'any-skill');
    assert.deepEqual(res, { text: '' });
    assert.ok(!('keyboard' in res), 'no keyboard member is ever returned');
  });

  it('uses the LAST marker occurrence when several are present', () => {
    const first = `[PA_KEYBOARD]: ${JSON.stringify({ buttons: [{ text: 'Old', callback_data: 'cf:y' }] })}`;
    const last = `[PA_KEYBOARD]: ${JSON.stringify({ buttons: [{ text: 'New', callback_data: 'rm:done' }] })}`;
    const res = stripKeyboardEnvelope(`Report\n${first}\nmore\n${last}`, 'any-skill');
    // parseMetadata parity: only the LAST marker occurrence is stripped; a stale
    // earlier envelope line stays in the delivered text exactly as a stale
    // [PA_META] line does.
    assert.deepEqual(res, { text: `Report\n${first}\nmore` });
    assert.ok(!('keyboard' in res), 'no keyboard member is ever returned');
  });

  it('keeps trailing content in the remainder after the envelope line', () => {
    // The payload is bounded at the LINE end, so a sentinel line after the
    // envelope survives the strip and suppresses the send.
    const env = `[PA_KEYBOARD]: ${JSON.stringify({ buttons: [{ text: 'Go', callback_data: 'cf:y' }] })}`;
    const res = stripKeyboardEnvelope(`Report\n${env}\nNO_OUTPUT`, 'any-skill');
    assert.deepEqual(res, { text: 'Report\nNO_OUTPUT' });
    assert.ok(!('keyboard' in res), 'no keyboard member is ever returned');
  });
});

// ---------------------------------------------------------------------------
// PA runtime block (2026-09-16 evangelism wave WP-6, OD-8): the operator-facing
// pa commands (ping/notify/watch/topic-task/ref/health/doctor/claims/recall)
// existed but no `pa run` prompt surface named them. The block is appended to
// every LLM-worker skill prompt; cmd: skills bypass the LLM path entirely.
// ---------------------------------------------------------------------------

describe('runCommand — PA runtime block (WP-6)', () => {
  it('appends "## PA runtime (this run)" to an LLM-worker skill prompt', async () => {
    const echoScript = await writeScript('echo-runtime.js', `
      const fs = require('fs');
      const arg = process.argv[2];
      process.stdout.write(arg.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg);
    `);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [echoScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);
    await createTempSkill(tempDir, 'runtime-skill', ['---', '---', 'prompt'].join('\n'));

    await runCommand('runtime-skill');

    const files = await readdir(join(tempDir, 'logs', 'runtime-skill'));
    const logFile = files.find(f => f.endsWith('.log'));
    assert.ok(logFile, 'run log should exist');
    const output = await readFile(join(tempDir, 'logs', 'runtime-skill', logFile), 'utf8');
    assert.ok(output.includes('## PA runtime (this run)'), 'LLM-worker prompt must carry the runtime block');
    assert.ok(output.includes('`pa ping`'), 'runtime block must name pa ping');
  });

  it('does not append to a cmd: shell skill (prompt never ships)', async () => {
    const echoScript = await writeScript('cmd-echo.js', 'console.log("cmd ran");');
    const cmdScript = echoScript.split('\\').join('/');
    await createTempConfig(tempDir, []);
    await createTempSkill(tempDir, 'cmd-skill', [
      '---',
      `cmd: "node ${cmdScript}"`,
      '---',
      'unused prompt',
    ].join('\n'));

    const result = await runCommand('cmd-skill');

    assert.equal(result.success, true, 'cmd skill must still run through its own branch');
    const files = await readdir(join(tempDir, 'logs', 'cmd-skill'));
    const logFile = files.find(f => f.endsWith('.log'));
    if (logFile) {
      const output = await readFile(join(tempDir, 'logs', 'cmd-skill', logFile), 'utf8');
      assert.ok(!output.includes('## PA runtime (this run)'), 'cmd skill output must not carry the block');
    }
  });

  it('a retired PA_RUNTIME_BLOCK_DISABLED=1 in the env leaves the block in place', async () => {
    const echoScript = await writeScript('echo-runtime-off.js', `
      const fs = require('fs');
      const arg = process.argv[2];
      process.stdout.write(arg.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg);
    `);
    await createTempConfig(tempDir, [
      { name: 'w1', command: 'node', args: [echoScript, '{prompt}'], check: 'echo ok', priority: 1 },
    ]);
    await createTempSkill(tempDir, 'runtime-off-skill', ['---', '---', 'prompt'].join('\n'));

    const prev = process.env.PA_RUNTIME_BLOCK_DISABLED;
    process.env.PA_RUNTIME_BLOCK_DISABLED = '1';
    try {
      await runCommand('runtime-off-skill');
    } finally {
      if (prev === undefined) delete process.env.PA_RUNTIME_BLOCK_DISABLED;
      else process.env.PA_RUNTIME_BLOCK_DISABLED = prev;
    }

    const files = await readdir(join(tempDir, 'logs', 'runtime-off-skill'));
    const logFile = files.find(f => f.endsWith('.log'));
    assert.ok(logFile, 'run log should exist');
    const output = await readFile(join(tempDir, 'logs', 'runtime-off-skill', logFile), 'utf8');
    assert.ok(output.includes('## PA runtime (this run)'), 'retired env var must not suppress the block');
  });

  it('the runtime block stays within the 900-char cap', () => {
    const block = '\n\n## PA runtime (this run)\n' + PA_RUNTIME_BLOCK;
    assert.ok(block.length <= 900, `block is ${block.length} chars — must stay <=900`);
  });
});
