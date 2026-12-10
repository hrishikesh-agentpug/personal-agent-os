/**
 * Glance writer module tests (WP-G5, 2026-11-10; spec ST-9).
 * Throwaway PA_HOME; an in-process mock HTTP server stands in for Groq. The
 * module under test is loaded at RUN time (require of a computed path) so this
 * file compiles before the module exists — a static import of a missing file
 * would fail the whole pa build (noEmitOnError).
 * NOTE: the statements below MUST stay above the other imports — tsc's CJS
 * emit keeps require() calls in source order.
 */

import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
process.env.PA_HOME = join(tmpdir(), `glance-writer-test-${process.pid}-${Date.now()}`);
delete process.env.GROQ_API_KEY;

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { rm, writeFile, mkdir } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { paHome } from '../src/paths.js';
import { MEMBER_SECRET_ALLOWLIST } from '../src/lib/member-env.js';
import { rmRetry } from './rm-retry.js';
import type { PaConfig } from '../src/types.js';

const TENANT = 't-writertest';
const CONV_DEVIN = 'vi-writer-devin';
const CONV_ZCLAUDE = 'vi-writer-zclaude';
const CONV_NONE = 'vi-writer-none';
const CONV_CLAUDE = 'vi-writer-claude';

let server: Server;
let port = 0;
const seen: Array<{ method: string; url: string; auth: string | undefined; body: string }> = [];

function ledgerPath(): string {
  return join(paHome(), 'voice-inbox', 'ledger.sqlite');
}

function setupLedger(): void {
  mkdirSync(dirname(ledgerPath()), { recursive: true });
  const db = new Database(ledgerPath());
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      source TEXT NOT NULL,
      request_text TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      conversation_id TEXT NOT NULL DEFAULT '',
      worker_cli TEXT
    );
  `);
  const rows: Array<[string, string, string | null]> = [
    ['w-t-devin', CONV_DEVIN, 'devin'],
    ['w-t-zclaude', CONV_ZCLAUDE, 'zclaude'],
    ['w-t-none', CONV_NONE, null],
    ['w-t-claude', CONV_CLAUDE, 'claude'],
  ];
  for (const [id, conv, cli] of rows) {
    db.prepare(
      `INSERT OR REPLACE INTO tasks (task_id, tenant_id, source, request_text, state, created_at, updated_at, conversation_id, worker_cli)
       VALUES (?, ?, 'text', 'req', 'running', '2026-11-10T01:00:00Z', '2026-11-10T01:00:00Z', ?, ?)`
    ).run(id, TENANT, conv, cli);
  }
  db.close();
}

function loadW(): Record<string, any> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(join(__dirname, '..', 'src', 'lib', 'model-router', 'glance-writer.js')) as Record<string, any>;
}

function claudeConfig(extra: Record<string, unknown> = {}): () => Promise<PaConfig> {
  return async () =>
    ({ workers: [{ name: 'claude', command: 'C:/fake/claude.exe', ...extra }] }) as unknown as PaConfig;
}

const NO_PREFS = { cli: {}, model: {} };
const CATALOG = {
  version: 1,
  generatedAt: '2026-11-10T00:00:00Z',
  workers: { claude: { live: ['opus', 'haiku'], source: 'test', probed: false, default: 'opus' } },
  deprecated: {},
};
const RUNTIME = {
  version: 1,
  models: {
    haiku: { aliases: [], strengths: { speed: 0.9 }, latency: 'fast', quotaBurn: 'light', cost: 'flat', asOf: '2026-11-10' },
    opus: { aliases: [], strengths: { reasoning: 0.9 }, latency: 'slow', quotaBurn: 'heavy', cost: 'flat', asOf: '2026-11-10' },
  },
};

function claudeDeps(extra: Record<string, unknown> = {}): Record<string, any> {
  return {
    loadConfigFn: claudeConfig(),
    prefs: NO_PREFS,
    resolutionDeps: { catalog: CATALOG, prefs: NO_PREFS, runtime: RUNTIME },
    ...extra,
  };
}

function baseInput(conv: string, extra: Record<string, unknown> = {}): Record<string, any> {
  return { ledgerPath: ledgerPath(), conversationId: conv, tenantId: TENANT, liveTaskIds: ['x'], ...extra };
}

before(async () => {
  setupLedger();
  server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if ((req.url ?? '').startsWith('/ok/')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: 'Groq says the export is running.' } }] }));
      }
      // /hang/ never responds.
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rmRetry(paHome());
});

describe('glance-writer', () => {
  it('W1 skip reasons', async () => {
    const W = loadW();
    assert.deepEqual(await W.resolveGlanceWriter(baseInput(CONV_DEVIN), claudeDeps()), { skip: 'no-tool-less-mode' });
    // zclaude speaks the same tool-less claude-CLI dialect (2026-12-04 rung-2
    // wave), so it is IN-family: with a claude-only worker config it passes the
    // family gate and fails later at the worker lookup.
    assert.deepEqual(await W.resolveGlanceWriter(baseInput(CONV_ZCLAUDE), claudeDeps()), { skip: 'no-worker-config' });
    assert.deepEqual(await W.resolveGlanceWriter(baseInput(CONV_CLAUDE, { liveTaskIds: [] }), claudeDeps()), { skip: 'no-live-work' });
    assert.deepEqual(await W.resolveGlanceWriter(baseInput(CONV_NONE), claudeDeps()), { skip: 'no-family' });
    assert.deepEqual(
      await W.resolveGlanceWriter(baseInput(CONV_CLAUDE), claudeDeps({ loadConfigFn: async () => ({ workers: [] }) as unknown as PaConfig })),
      { skip: 'no-worker-config' }
    );
    assert.deepEqual(
      await W.resolveGlanceWriter(baseInput(CONV_CLAUDE), claudeDeps({ loadConfigFn: claudeConfig({ manual_only: true }) })),
      { skip: 'manual-only' }
    );
    assert.deepEqual(
      await W.resolveGlanceWriter(baseInput(CONV_CLAUDE), claudeDeps({ prefs: { cli: { claude: false }, model: {} } })),
      { skip: 'cli-disabled' }
    );
    assert.deepEqual(
      await W.resolveGlanceWriter(baseInput(CONV_CLAUDE), claudeDeps({ resolutionDeps: { catalog: null, prefs: NO_PREFS, runtime: null } })),
      { skip: 'no-catalog-model' }
    );
  });

  it('W2 model from the seam', async () => {
    const W = loadW();
    assert.deepEqual(await W.resolveGlanceWriter(baseInput(CONV_CLAUDE), claudeDeps()), {
      cli: 'claude',
      command: 'C:/fake/claude.exe',
      model: 'haiku',
    });
  });

  it('W3 argv', () => {
    const W = loadW();
    assert.deepEqual(W.glanceWriterArgs('haiku'), [
      '-p', '--model', 'haiku', '--output-format', 'json', '--tools', '', '--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence',
    ]);
  });

  it('W4 env keeps OS variables plus the launch secrets an AI CLI reads (MEMBER_SECRET_ALLOWLIST), nothing else', () => {
    const W = loadW();
    const env = W.glanceWriterEnv({
      PATH: 'p', SystemRoot: 's', USERPROFILE: 'u', TYPESAFE_API_KEY: 't', GROQ_API_KEY: 'g',
      ZHIPU_API_KEY: 'z', ANTHROPIC_BASE_URL: 'a', SOME_FLAG: 'x',
    });
    assert.deepEqual(Object.keys(env).sort(), ['PATH', 'SystemRoot', 'USERPROFILE', 'ZHIPU_API_KEY']);
  });

  it('W5 the family one-shot answers, tool-less, redacted', async () => {
    const W = loadW();
    const calls: Array<Record<string, any>> = [];
    const token = 'ghp_' + 'A'.repeat(36);
    const answer = await W.runGlanceWriterChain(
      baseInput(CONV_CLAUDE, { prompt: `Q: is it done? Context: token ${token}` }),
      claudeDeps({
        familyRunnerFn: async (call: Record<string, any>) => {
          calls.push(call);
          return { ok: true, stdout: JSON.stringify({ type: 'result', is_error: false, result: 'The export is still running.' }) };
        },
      })
    );
    assert.equal(answer, 'The export is still running.');
    assert.equal(calls.length, 1);
    const c = calls[0]!;
    assert.deepEqual(c.args, W.glanceWriterArgs('haiku'));
    // The CLI launch keys (MEMBER_SECRET_ALLOWLIST) ride on purpose when the host env has them; nothing else secret-shaped.
    assert.deepEqual(Object.keys(c.env).filter((k) => /KEY|TOKEN|SECRET/i.test(k) && !MEMBER_SECRET_ALLOWLIST.includes(k)), []);
    assert.match(String(c.cwd).replace(/\\/g, '/'), /glance-writer$/);
    assert.ok(!String(c.prompt).includes(token));
    assert.ok(String(c.prompt).includes('<redacted:token>'), String(c.prompt));
    assert.ok(c.timeoutMs > 0 && c.timeoutMs <= 15000, String(c.timeoutMs));
  });

  it('W6 Groq fallback keeps today semantics', async () => {
    const W = loadW();
    await mkdir(paHome(), { recursive: true });
    await writeFile(join(paHome(), 'secrets.env'), 'GROQ_API_KEY=test-key\n');
    const prev = process.env.GROQ_BASE_URL;
    process.env.GROQ_BASE_URL = `http://127.0.0.1:${port}/ok`;
    seen.length = 0;
    try {
      const answer = await W.runGlanceWriterChain(baseInput(CONV_DEVIN, { prompt: 'Q: status?' }), claudeDeps());
      assert.equal(answer, 'Groq says the export is running.');
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.method, 'POST');
      assert.equal(seen[0]!.url, '/ok/chat/completions');
      assert.equal(seen[0]!.auth, 'Bearer test-key');
      assert.equal(JSON.parse(seen[0]!.body).model, 'openai/gpt-oss-20b');
    } finally {
      if (prev === undefined) delete process.env.GROQ_BASE_URL;
      else process.env.GROQ_BASE_URL = prev;
      await rm(join(paHome(), 'secrets.env'), { force: true });
    }
  });

  it('W7 the chain deadline is hard', { timeout: 20000 }, async () => {
    const W = loadW();
    await writeFile(join(paHome(), 'secrets.env'), 'GROQ_API_KEY=test-key\n');
    const prevBase = process.env.GROQ_BASE_URL;
    const prevMs = process.env.PA_GLANCE_WRITER_CHAIN_MS;
    process.env.GROQ_BASE_URL = `http://127.0.0.1:${port}/hang`;
    process.env.PA_GLANCE_WRITER_CHAIN_MS = '1500';
    try {
      const t0 = Date.now();
      const answer = await W.runGlanceWriterChain(baseInput(CONV_DEVIN, { prompt: 'Q: status?' }), claudeDeps());
      assert.equal(answer, null);
      assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
    } finally {
      if (prevBase === undefined) delete process.env.GROQ_BASE_URL;
      else process.env.GROQ_BASE_URL = prevBase;
      if (prevMs === undefined) delete process.env.PA_GLANCE_WRITER_CHAIN_MS;
      else process.env.PA_GLANCE_WRITER_CHAIN_MS = prevMs;
      await rm(join(paHome(), 'secrets.env'), { force: true });
    }
  });

  it('W8 a slow family runner is bounded', { timeout: 30000 }, async () => {
    const W = loadW();
    await rm(join(paHome(), 'secrets.env'), { force: true });
    delete process.env.GROQ_API_KEY;
    const prevMs = process.env.PA_GLANCE_WRITER_CHAIN_MS;
    process.env.PA_GLANCE_WRITER_CHAIN_MS = '9000';
    let handed = -1;
    try {
      const t0 = Date.now();
      const answer = await W.runGlanceWriterChain(
        baseInput(CONV_CLAUDE, { prompt: 'Q: status?' }),
        claudeDeps({
          familyRunnerFn: async (call: Record<string, any>) => {
            handed = call.timeoutMs;
            await new Promise((r) => setTimeout(r, call.timeoutMs));
            return { ok: false, error: 'timeout' };
          },
        })
      );
      assert.equal(answer, null);
      assert.ok(handed > 0 && handed <= 4000, String(handed));
      assert.ok(Date.now() - t0 < 12000, `took ${Date.now() - t0} ms`);
    } finally {
      if (prevMs === undefined) delete process.env.PA_GLANCE_WRITER_CHAIN_MS;
      else process.env.PA_GLANCE_WRITER_CHAIN_MS = prevMs;
    }
  });

  it('W9 neutraliser leaves no @', () => {
    const W = loadW();
    const out = W.neutraliseMentions('@C:/x/secret.txt and see @~/y, a@b.c');
    assert.ok(!String(out).includes('@'), out);
    assert.equal(out, '(at)C:/x/secret.txt and see (at)~/y, a(at)b.c');
  });

  it('W10 neutraliser is applied on the family call', async () => {
    const W = loadW();
    const calls: Array<Record<string, any>> = [];
    await W.runGlanceWriterChain(
      baseInput(CONV_CLAUDE, { prompt: 'look at @C:/secret.txt please' }),
      claudeDeps({
        familyRunnerFn: async (call: Record<string, any>) => {
          calls.push(call);
          return { ok: true, stdout: JSON.stringify({ is_error: false, result: 'fine' }) };
        },
      })
    );
    assert.equal(calls.length, 1);
    assert.ok(!String(calls[0]!.prompt).includes('@'), String(calls[0]!.prompt));
    assert.ok(String(calls[0]!.prompt).includes('(at)C:/secret.txt'));
  });

  it('W11 the real runner delivers argv, env allowlist and stdin to the child', async () => {
    const W = loadW();
    const { createClaudeLabelerRunner } = require(join(__dirname, '..', 'src', 'lib', 'typesafe-judge-eval.js')) as Record<string, any>;
    const stub = join(paHome(), 'stub-child.js');
    await mkdir(paHome(), { recursive: true });
    writeFileSync(
      stub,
      "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(JSON.stringify({argv:process.argv.slice(2),env:Object.keys(process.env),stdin:d,cwd:process.cwd()})));"
    );
    process.env.W11_SECRET_KEY = 'leak';
    try {
      const res = await createClaudeLabelerRunner(
        process.execPath, paHome(), 10000, [stub, ...W.glanceWriterArgs('haiku')], W.glanceWriterEnv(process.env)
      )('hello prompt');
      assert.equal(res.ok, true, JSON.stringify(res));
      const got = JSON.parse(res.stdout);
      assert.deepEqual(got.argv, W.glanceWriterArgs('haiku'));
      assert.equal(got.stdin, 'hello prompt');
      assert.ok(!got.env.some((k: string) => /KEY|TOKEN|SECRET/i.test(k) && !MEMBER_SECRET_ALLOWLIST.includes(k)), got.env.join(','));
    } finally {
      delete process.env.W11_SECRET_KEY;
    }
  });

  it('W12 defaultFamilyRunner hands the child the allowlisted env only', async () => {
    const W = loadW();
    const script =
      "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(JSON.stringify({env:Object.keys(process.env),stdin:d})));";
    const saved: Record<string, string | undefined> = {};
    const planted = { GLANCE_CANARY_SECRET: 'canary', GROQ_API_KEY: 'g', PA_WORKER_CLI: 'claude' };
    for (const [k, v] of Object.entries(planted)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      await mkdir(paHome(), { recursive: true });
      const res = await W.defaultFamilyRunner({
        command: process.execPath,
        args: ['-e', script],
        env: W.glanceWriterEnv(process.env),
        cwd: paHome(),
        timeoutMs: 10000,
        prompt: 'prompt via stdin',
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      const got = JSON.parse(res.stdout) as { env: string[]; stdin: string };
      assert.equal(got.stdin, 'prompt via stdin');
      for (const k of Object.keys(planted)) assert.ok(!got.env.some((e) => e.toUpperCase() === k), `${k} leaked`);
      assert.ok(got.env.some((e) => e.toUpperCase() === 'PATH' || e.toUpperCase() === 'SYSTEMROOT'), got.env.join(','));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('W13 a throwing family runner falls through to Groq', async () => {
    const W = loadW();
    await writeFile(join(paHome(), 'secrets.env'), 'GROQ_API_KEY=test-key\n');
    const prev = process.env.GROQ_BASE_URL;
    process.env.GROQ_BASE_URL = `http://127.0.0.1:${port}/ok`;
    seen.length = 0;
    try {
      const answer = await W.runGlanceWriterChain(
        baseInput(CONV_CLAUDE, { prompt: 'Q: status?' }),
        claudeDeps({ familyRunnerFn: async () => { throw new Error('boom'); } })
      );
      assert.equal(answer, 'Groq says the export is running.');
      assert.equal(seen.length, 1);
    } finally {
      if (prev === undefined) delete process.env.GROQ_BASE_URL;
      else process.env.GROQ_BASE_URL = prev;
      await rm(join(paHome(), 'secrets.env'), { force: true });
    }
  });

  it('W15 zclaude is a tool-less family: the sticky zclaude incumbent resolves', async () => {
    const W = loadW();
    const zdeps: Record<string, any> = {
      loadConfigFn: async () =>
        ({ workers: [{ name: 'zclaude', command: 'C:/fake/zclaude.cmd' }] }) as unknown as PaConfig,
      prefs: NO_PREFS,
      resolutionDeps: {
        catalog: {
          ...CATALOG,
          workers: { zclaude: { live: ['glm-5.3-flash'], source: 'test', probed: false, default: 'glm-5.3-flash' } },
        },
        prefs: NO_PREFS,
        runtime: {
          version: 1,
          models: {
            'glm-5.3-flash': { aliases: [], strengths: { speed: 0.9 }, latency: 'fast', quotaBurn: 'light', cost: 'flat', asOf: '2026-11-10' },
          },
        },
      },
    };
    assert.deepEqual(await W.resolveGlanceWriter(baseInput(CONV_ZCLAUDE), zdeps), {
      cli: 'zclaude',
      command: 'C:/fake/zclaude.cmd',
      model: 'glm-5.3-flash',
    });
  });

  it('W14 family runner and Groq both failing gives null', async () => {
    const W = loadW();
    await writeFile(join(paHome(), 'secrets.env'), 'GROQ_API_KEY=test-key\n');
    const prev = process.env.GROQ_BASE_URL;
    process.env.GROQ_BASE_URL = 'http://127.0.0.1:1/nothing';
    try {
      const answer = await W.runGlanceWriterChain(
        baseInput(CONV_CLAUDE, { prompt: 'Q: status?' }),
        claudeDeps({ familyRunnerFn: () => Promise.reject(new Error('boom')) })
      );
      assert.equal(answer, null);
    } finally {
      if (prev === undefined) delete process.env.GROQ_BASE_URL;
      else process.env.GROQ_BASE_URL = prev;
      await rm(join(paHome(), 'secrets.env'), { force: true });
    }
  });
});
