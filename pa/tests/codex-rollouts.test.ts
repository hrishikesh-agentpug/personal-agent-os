import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import type * as fsNode from 'fs';
// Deliberately a raw `require('fs')` (CommonJS module — see pa/CLAUDE.md),
// not `import * as fsNode from 'fs'`: TS's ESM-interop namespace wrapper for
// builtins defines `createReadStream` as a non-configurable getter, so it
// cannot be monkey-patched. The plain CJS `require('fs')` object IS the real,
// writable/configurable module object that `orphan-attribution.ts`'s own
// `import { createReadStream } from 'fs'` reads from at call time (compiles
// to `fs_1.createReadStream(...)`, a property lookup on this same object).
const fsReq: typeof fsNode = require('fs');
import { tmpdir } from 'os';
import { join } from 'path';

const REPO_ROOT = 'C:/fake/repo';

function dayDir(root: string, now: number, d: number): string {
  const dt = new Date(now - d * 86_400_000);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return join(root, String(y), m, day);
}

async function writeRollout(root: string, now: number, name: string, lines: unknown[]): Promise<string> {
  const dir = dayDir(root, now, 0);
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return file;
}

function sessionMeta(cwd: string, originator = 'cli') {
  return { type: 'session_meta', payload: { cwd, originator, session_id: 'sess-1' } };
}

describe('codex-rollouts', () => {
  let sessionsRoot: string;
  let prevEnv: string | undefined;

  beforeEach(async () => {
    sessionsRoot = await mkdtemp(join(tmpdir(), 'pa-codex-sessions-'));
    prevEnv = process.env.PA_CODEX_SESSIONS_DIR;
    process.env.PA_CODEX_SESSIONS_DIR = sessionsRoot;
  });

  afterEach(async () => {
    if (prevEnv === undefined) delete process.env.PA_CODEX_SESSIONS_DIR;
    else process.env.PA_CODEX_SESSIONS_DIR = prevEnv;
    await rm(sessionsRoot, { recursive: true, force: true });
  });

  it('parseApplyPatchPaths extracts Add/Update/Delete/Move targets', async () => {
    const { parseApplyPatchPaths } = await import('../src/lib/orphan-attribution.js');
    const patch = [
      '*** Add File: a/new.ts',
      'content',
      '*** Update File: b/existing.ts',
      '*** Delete File: c/gone.ts',
      '*** Move to: d/renamed.ts',
    ].join('\n');
    assert.deepEqual(parseApplyPatchPaths(patch), ['a/new.ts', 'b/existing.ts', 'c/gone.ts', 'd/renamed.ts']);
  });

  it('attributes a patch_apply_end change inside the repo', async () => {
    const { scanCodexRollouts } = await import('../src/lib/orphan-attribution.js');
    const now = Date.now();
    await writeRollout(sessionsRoot, now, 'rollout-a.jsonl', [
      sessionMeta(REPO_ROOT),
      {
        timestamp: new Date(now - 60_000).toISOString(),
        type: 'event_msg',
        payload: { type: 'patch_apply_end', success: true, changes: { [`${REPO_ROOT}/pa/src/lib/a.ts`]: {} } },
      },
    ]);
    const res = await scanCodexRollouts(REPO_ROOT, 24 * 60 * 60 * 1000, { now });
    assert.equal(res.edits.length, 1);
    assert.equal(res.edits[0].path, 'pa/src/lib/a.ts');
  });

  it('attributes a custom_tool_call apply_patch with relative paths against the session cwd', async () => {
    const { scanCodexRollouts } = await import('../src/lib/orphan-attribution.js');
    const now = Date.now();
    await writeRollout(sessionsRoot, now, 'rollout-b.jsonl', [
      sessionMeta(`${REPO_ROOT}/pa`),
      {
        timestamp: new Date(now - 60_000).toISOString(),
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Add File: src/lib/b.ts\nhello' },
      },
    ]);
    const res = await scanCodexRollouts(REPO_ROOT, 24 * 60 * 60 * 1000, { now });
    assert.equal(res.edits.length, 1);
    assert.equal(res.edits[0].path, 'pa/src/lib/b.ts');
  });

  it('skips codex_exec rollouts', async () => {
    const { scanCodexRollouts } = await import('../src/lib/orphan-attribution.js');
    const now = Date.now();
    // Positive control: one interactive rollout and one codex_exec rollout,
    // each patching a DIFFERENT path — only the interactive path must come
    // back, so the test cannot pass against an empty-returning stub.
    await writeRollout(sessionsRoot, now, 'rollout-interactive.jsonl', [
      sessionMeta(REPO_ROOT, 'cli'),
      {
        timestamp: new Date(now - 60_000).toISOString(),
        type: 'event_msg',
        payload: { type: 'patch_apply_end', success: true, changes: { [`${REPO_ROOT}/interactive.ts`]: {} } },
      },
    ]);
    await writeRollout(sessionsRoot, now, 'rollout-headless.jsonl', [
      sessionMeta(REPO_ROOT, 'codex_exec'),
      {
        timestamp: new Date(now - 60_000).toISOString(),
        type: 'event_msg',
        payload: { type: 'patch_apply_end', success: true, changes: { [`${REPO_ROOT}/headless.ts`]: {} } },
      },
    ]);
    const res = await scanCodexRollouts(REPO_ROOT, 24 * 60 * 60 * 1000, { now });
    const paths = res.edits.map((e) => e.path);
    assert.ok(paths.includes('interactive.ts'), 'the interactive rollout must be attributed');
    assert.ok(!paths.includes('headless.ts'), 'the codex_exec rollout must be skipped');
  });

  it('skips a session whose cwd is outside the repo', async () => {
    const { scanCodexRollouts } = await import('../src/lib/orphan-attribution.js');
    const now = Date.now();
    await writeRollout(sessionsRoot, now, 'rollout-outside.jsonl', [
      sessionMeta('C:/somewhere/else'),
      {
        timestamp: new Date(now - 60_000).toISOString(),
        type: 'event_msg',
        payload: { type: 'patch_apply_end', success: true, changes: { 'C:/somewhere/else/x.ts': {} } },
      },
    ]);
    const res = await scanCodexRollouts(REPO_ROOT, 24 * 60 * 60 * 1000, { now });
    assert.equal(res.edits.length, 0);
  });

  it('ignores patch_apply_end with success false', async () => {
    const { scanCodexRollouts } = await import('../src/lib/orphan-attribution.js');
    const now = Date.now();
    await writeRollout(sessionsRoot, now, 'rollout-fail.jsonl', [
      sessionMeta(REPO_ROOT),
      {
        timestamp: new Date(now - 60_000).toISOString(),
        type: 'event_msg',
        payload: { type: 'patch_apply_end', success: false, changes: { [`${REPO_ROOT}/failed.ts`]: {} } },
      },
    ]);
    const res = await scanCodexRollouts(REPO_ROOT, 24 * 60 * 60 * 1000, { now });
    assert.equal(res.edits.length, 0);
  });

  it('drops edits older than the window and rollouts not modified inside it', async () => {
    const { scanCodexRollouts } = await import('../src/lib/orphan-attribution.js');
    const { utimes } = await import('fs/promises');
    const now = Date.now();
    const file = await writeRollout(sessionsRoot, now, 'rollout-old.jsonl', [
      sessionMeta(REPO_ROOT),
      {
        timestamp: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
        type: 'event_msg',
        payload: { type: 'patch_apply_end', success: true, changes: { [`${REPO_ROOT}/stale.ts`]: {} } },
      },
    ]);
    const old = new Date(now - 2 * 60 * 60 * 1000);
    await utimes(file, old, old);
    const res = await scanCodexRollouts(REPO_ROOT, 60 * 60 * 1000, { now }); // 1 h window
    assert.equal(res.edits.length, 0);
  });

  it('sets budgetExhausted when the budget is 0', async () => {
    const { scanCodexRollouts } = await import('../src/lib/orphan-attribution.js');
    const now = Date.now();
    await writeRollout(sessionsRoot, now, 'rollout-budget.jsonl', [
      sessionMeta(REPO_ROOT),
      {
        timestamp: new Date(now - 60_000).toISOString(),
        type: 'event_msg',
        payload: { type: 'patch_apply_end', success: true, changes: { [`${REPO_ROOT}/budget.ts`]: {} } },
      },
    ]);
    const res = await scanCodexRollouts(REPO_ROOT, 24 * 60 * 60 * 1000, { now, budgetMs: 0 });
    assert.equal(res.budgetExhausted, true);
  });

  it('closes the file handle deterministically when readSessionMeta breaks early (no session_meta in the first 5 lines)', async () => {
    const { scanCodexRollouts } = await import('../src/lib/orphan-attribution.js');
    const now = Date.now();
    // No line is a session_meta record, so readSessionMeta reads past its
    // 5-line cap and breaks out early without ever reaching EOF — the exact
    // path that used to leave the underlying read stream/fd open (item 5).
    // Lines are padded well past the default 64KB highWaterMark so the
    // underlying stream genuinely has NOT hit EOF at break time — on a
    // small file the OS/stream auto-closes on EOF regardless of cleanup
    // logic, which would mask the leak entirely.
    const bigPad = 'x'.repeat(500);
    const filler = Array.from({ length: 5000 }, (_, i) => ({ type: 'other', idx: i, pad: bigPad }));
    const file = await writeRollout(sessionsRoot, now, 'rollout-leak.jsonl', filler);

    const capturedStreams: fsNode.ReadStream[] = [];
    const originalCreateReadStream = fsReq.createReadStream;
    const spy = ((...args: Parameters<typeof fsReq.createReadStream>) => {
      const s = originalCreateReadStream(...(args as [string]));
      capturedStreams.push(s);
      return s;
    }) as typeof fsReq.createReadStream;
    fsReq.createReadStream = spy;

    let res;
    try {
      res = await scanCodexRollouts(REPO_ROOT, 24 * 60 * 60 * 1000, { now });
    } finally {
      fsReq.createReadStream = originalCreateReadStream;
    }

    assert.equal(res.edits.length, 0);
    assert.equal(capturedStreams.length, 1, 'expected exactly one read stream opened for the rollout file');
    // Deterministic-close proof: checked immediately, with no delay for GC
    // or an async 'close' propagation to eventually catch up.
    assert.equal(
      capturedStreams[0].destroyed,
      true,
      'the read stream must be destroyed deterministically once readSessionMeta breaks early, not left open for something else to eventually reclaim',
    );
  });
});
