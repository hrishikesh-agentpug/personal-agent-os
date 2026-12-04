import { mkdir, rm, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { before, describe, it, after } from 'node:test';
import assert from 'node:assert/strict';

const execFileAsync = promisify(execFile);

// Compiled location of the bot's entry point for the WP-5 startup-gate
// subprocess arm. pa's suite runs BEFORE the bot build step in CI
// (projects/telegram-bot builds after pa per ci.yml), so the file is absent
// there and that one arm skips; locally (and on the bot's own gates) it runs.
const BOT_MAIN_JS = join(__dirname, '..', '..', '..', 'projects', 'telegram-bot', 'dist', 'main.js');

describe('healthCommand', () => {
  let tempHome: string;
  let originalPaHome: string | undefined;

  before(async () => {
    // Create a temp PA_HOME directory
    tempHome = join(tmpdir(), `pa-health-test-${Date.now()}`);
    await mkdir(tempHome, { recursive: true });

    // Set up minimal secrets to avoid FAIL results (WP-06 matrix: the
    // principal is the only required key)
    await writeFile(join(tempHome, 'secrets.env'), 'TELEGRAM_BOT_TOKEN=test\nTELEGRAM_CHAT_ID=123\nPA_OPERATOR_USER_ID=pa-health-test\n');

    // Create lock file to avoid bot-process FAIL
    await writeFile(join(tempHome, 'telegram-bot.lock'), '99999\n');

    // Store original PA_HOME
    originalPaHome = process.env.PA_HOME;

    // Set PA_HOME to temp directory
    process.env.PA_HOME = tempHome;
  });

  after(async () => {
    // Restore original PA_HOME
    if (originalPaHome !== undefined) {
      process.env.PA_HOME = originalPaHome;
    } else {
      delete process.env.PA_HOME;
    }

    // Clean up temp directory (optional, tmpdir handles this)
  });

  it('default run emits ANSI color codes', async () => {
    // Import after build to avoid circular dependency
    const { healthCommand } = await import('../src/commands/health.js');

    // Pin the env this assertion depends on — other test files may run with
    // NO_COLOR set and leak it into shared-process captures.
    const prevNoColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };

    try {
      await healthCommand();
    } finally {
      console.log = originalLog;
      if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
    }

    // Should contain color codes
    const output = logs.join('\n');
    assert.match(output, /\x1b\[/, 'default output should contain ANSI color codes');
    assert.match(output, /PA Health Check/, 'should contain PA Health Check header');
    assert.match(output, /\[OK\]/, 'should contain [OK] or [FAIL] label');
  });

  it('--no-color emits zero ANSI codes', async () => {
    const { healthCommand } = await import('../src/commands/health.js');

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };

    await healthCommand(['--no-color']);

    console.log = originalLog;

    const output = logs.join('\n');
    assert.equal(output.includes('\x1b'), false, '--no-color output should contain zero ANSI codes');
  });

  it('NO_COLOR env emits zero ANSI codes (env restored after)', async () => {
    const { healthCommand } = await import('../src/commands/health.js');

    const originalNoColor = process.env.NO_COLOR;
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };

    try {
      process.env.NO_COLOR = '1';
      await healthCommand();

      console.log = originalLog;

      const output = logs.join('\n');
      assert.equal(output.includes('\x1b'), false, 'NO_COLOR=1 output should contain zero ANSI codes');
    } finally {
      // Restore env
      if (originalNoColor !== undefined) {
        process.env.NO_COLOR = originalNoColor;
      } else {
        delete process.env.NO_COLOR;
      }
    }
  });

  it('--no-color keeps aligned labels', async () => {
    const { healthCommand } = await import('../src/commands/health.js');

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };

    await healthCommand(['--no-color']);

    console.log = originalLog;

    const output = logs.join('\n');
    // Should have [WARN] with padding (space after the closing bracket)
    assert.match(output, /\[WARN\] /, '--no-color output should keep aligned labels with padding');
  });
});

// ---------------------------------------------------------------------------
// Telegram-optional channel verdicts (W2 WP-5).
// NOTE on `enabled` values: pa's config.yaml is parsed under YAML 1.2, so
// `enabled: no` / `enabled: off` parse as STRINGS — parseChannels drops them as
// non-boolean and telegram stays enabled. Only a literal `enabled: false`
// disables the channel; the string forms are NOT exercised through a real
// config-file parse (the YAML-1.2 caveat is asserted once on the exported
// `shouldExitForDisabledChannel` seam with a hand-built block).
// ---------------------------------------------------------------------------
describe('channel verdicts (W2 WP-5)', () => {
  let chHome: string;
  let savedPaHome: string | undefined;
  let savedEngineEnv: string | undefined;

  before(async () => {
    chHome = join(tmpdir(), `pa-health-channels-${Date.now()}`);
    await mkdir(chHome, { recursive: true });
    savedPaHome = process.env.PA_HOME;
    savedEngineEnv = process.env.PA_VOICE_INBOX_ENGINE;
    process.env.PA_HOME = chHome;
  });

  after(async () => {
    if (savedPaHome !== undefined) process.env.PA_HOME = savedPaHome;
    else delete process.env.PA_HOME;
    if (savedEngineEnv !== undefined) process.env.PA_VOICE_INBOX_ENGINE = savedEngineEnv;
    else delete process.env.PA_VOICE_INBOX_ENGINE;
    await rm(chHome, { recursive: true, force: true }).catch(() => {});
  });

  async function writeConfig(channelsYaml: string | null): Promise<void> {
    const channelsBlock = channelsYaml === null ? '' : `\nchannels:\n${channelsYaml}`;
    await writeFile(join(chHome, 'config.yaml'), `workers: []${channelsBlock}\n`);
  }


  it('pwa.enabled:true + PA_VOICE_INBOX_ENGINE unset ⇒ engine OK; =0 ⇒ WARN rollback posture', async () => {
    await writeConfig('  pwa:\n    enabled: true\n');
    const { checkChannelEngine } = await import('../src/commands/health.js');
    delete process.env.PA_VOICE_INBOX_ENGINE;
    const on = await checkChannelEngine();
    assert.equal(on.name, 'engine');
    assert.equal(on.status, 'OK');
    process.env.PA_VOICE_INBOX_ENGINE = '0';
    const off = await checkChannelEngine();
    assert.equal(off.status, 'WARN');
    assert.ok(off.detail.includes('PA_VOICE_INBOX_ENGINE=0'), `detail should name the rollback env, got: ${off.detail}`);
    assert.ok(off.detail.includes('rollback posture'), `detail should name the rollback posture, got: ${off.detail}`);
  });

  it('WP-06: pwa literally disabled ⇒ engine row emits OK "off by design" (absent pwa block now defaults ON)', async () => {
    await writeConfig('  pwa:\n    enabled: false\n');
    const { checkChannelEngine } = await import('../src/commands/health.js');
    const r = await checkChannelEngine();
    assert.equal(r.name, 'engine');
    assert.equal(r.status, 'OK');
    assert.ok(r.detail.includes('pwa channel not enabled'), `got: ${r.detail}`);
  });

  it('config unreadable ⇒ engine WARN, never a fabricated FAIL', async () => {
    await rm(join(chHome, 'config.yaml'), { force: true });
    const { checkChannelEngine } = await import('../src/commands/health.js');
    const r = await checkChannelEngine();
    assert.equal(r.status, 'WARN');
    assert.ok(r.detail.includes('config unreadable'), `got: ${r.detail}`);
  });
});

// ---------------------------------------------------------------------------
// G5.2 — the bot's startup gate: telegram disabled ⇒ exits 0 before secrets.
// Subprocess arm (real entry path: acquireLock → gate → exitFn(0)). The bot's
// dist/ does not exist until after pa's suite in CI, so this arm skips there.
// ---------------------------------------------------------------------------
describe('bot channel-disabled startup gate (W2 WP-5, G5.2)', () => {
  it(
    'shouldExitForDisabledChannel: literal-false only (absent/true/"no" stay enabled)',
    { skip: !existsSync(BOT_MAIN_JS) },
    async () => {
      const m: any = await import(pathToFileURL(BOT_MAIN_JS).href);
      const fn = m.shouldExitForDisabledChannel;
      assert.equal(typeof fn, 'function');
      assert.equal(fn({ telegram: { enabled: false } }), true);
      assert.equal(fn(undefined), false, 'absent channels: must stay enabled');
      assert.equal(fn({ telegram: { enabled: true } }), false);
      // YAML-1.2 caveat: 'no'/'off' parse as strings upstream — a hand-built
      // block carrying one must NOT trip the literal-false gate.
      assert.equal(fn({ telegram: { enabled: 'no' } }), false);
    },
  );

  it(
    'channels.telegram.enabled:false ⇒ bot exits 0 with the disabled log line, no secrets needed',
    { skip: !existsSync(BOT_MAIN_JS) },
    async () => {
      const home = join(tmpdir(), `pa-bot-gate-${Date.now()}`);
      await mkdir(home, { recursive: true });
      // Deliberately NO secrets.env: the gate must fire before loadSecrets.
      await writeFile(
        join(home, 'config.yaml'),
        'workers: []\nchannels:\n  telegram:\n    enabled: false\n',
      );
      try {
        const env: Record<string, string | undefined> = {
          ...process.env,
          PA_HOME: home,
          // Strip deployment values — the child must prove it exits without them.
          TELEGRAM_BOT_TOKEN: undefined,
          TELEGRAM_CHAT_ID: undefined,
        };
        let stdout = '';
        let stderr = '';
        let exitCode: number | null;
        try {
          const res = await execFileAsync(process.execPath, [BOT_MAIN_JS], { env, timeout: 60_000 });
          stdout = res.stdout;
          stderr = res.stderr;
          exitCode = 0;
        } catch (e: any) {
          stdout = e.stdout ?? '';
          stderr = e.stderr ?? '';
          exitCode = typeof e.code === 'number' ? e.code : null;
        }
        const out = `${stdout}\n${stderr}`;
        assert.equal(exitCode, 0, `bot should exit 0 on a disabled telegram channel; stderr: ${stderr.slice(-500)}`);
        assert.match(out, /telegram channel disabled/, `expected the disabled log line, got: ${out.slice(-800)}`);
      } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  it(
    'channels absent ⇒ bot still exits 1 on missing secrets (gate inert)',
    { skip: !existsSync(BOT_MAIN_JS) },
    async () => {
      const home = join(tmpdir(), `pa-bot-gate-on-${Date.now()}`);
      await mkdir(home, { recursive: true });
      await writeFile(join(home, 'config.yaml'), 'workers: []\n');
      try {
        const env: Record<string, string | undefined> = {
          ...process.env,
          PA_HOME: home,
          TELEGRAM_BOT_TOKEN: undefined,
          TELEGRAM_CHAT_ID: undefined,
        };
        let exitCode: number | null;
        try {
          await execFileAsync(process.execPath, [BOT_MAIN_JS], { env, timeout: 60_000 });
          exitCode = 0;
        } catch (e: any) {
          exitCode = typeof e.code === 'number' ? e.code : null;
        }
        assert.equal(exitCode, 1, 'without the gate the bot should still fail on missing secrets');
      } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});
