import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, utimes, rm } from 'fs/promises';
import { join } from 'path';
import { homedir, tmpdir } from 'os';
import { scopeStateDirForCwd, findLatestStateFile } from '../src/state-monitor.js';
import { cwdToClaudeProjectDir } from '../src/lib/lane-engine/session-resume.js';

// dispatch-durability 2026-10-22 WP-2: claude-family state scans are narrowed
// to the dispatch cwd's project dir. The full ~/.claude/projects walk could
// read another concurrent worker's newest file (correctness) and cost minutes
// under load (the 2026-10-21 stall).

const CWD = 'C:\\Users\\x\\.pa\\topic-brains\\0_0';
const PROJECT_DIR = 'C--Users-x--pa-topic-brains-0-0';

let tempDir: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `pa-test-state-scope-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(tempDir, { recursive: true });
});

afterEach(async () => {
  try { await rm(tempDir, { recursive: true, force: true }); } catch {}
});

describe('scopeStateDirForCwd', () => {
  it('S1: narrows <homedir>/.claude/projects to the cwd project dir', () => {
    const root = join(homedir(), '.claude', 'projects');
    assert.equal(scopeStateDirForCwd(root, CWD), join(root, PROJECT_DIR));
  });

  it('S2: any other state dir is returned unchanged', () => {
    assert.equal(scopeStateDirForCwd(tempDir, CWD), tempDir);
    assert.equal(scopeStateDirForCwd(join(tempDir, 'state'), CWD), join(tempDir, 'state'));
  });

  it('S3: the comparison is case-insensitive on win32', { skip: process.platform !== 'win32' }, () => {
    const root = join(homedir(), '.CLAUDE', 'Projects');
    assert.equal(scopeStateDirForCwd(root, CWD), join(root, PROJECT_DIR));
  });
});

describe('findLatestStateFile over a scoped tree', () => {
  it('S4: a scoped scan returns the cwd project dir newest file, never another project dir newest', async () => {
    const otherDir = join(tempDir, 'X--Demo-Repo');
    const cwdDir = join(tempDir, PROJECT_DIR);
    await mkdir(otherDir, { recursive: true });
    await mkdir(cwdDir, { recursive: true });

    const cwdOld = join(cwdDir, 'old.jsonl');
    const cwdNew = join(cwdDir, 'new.jsonl');
    const otherNewest = join(otherDir, 'newest.jsonl');
    await writeFile(cwdOld, '{}\n');
    await writeFile(cwdNew, '{}\n');
    await writeFile(otherNewest, '{}\n');

    const base = Math.floor(Date.now() / 1000) - 3600;
    await utimes(cwdOld, base, base);
    await utimes(cwdNew, base + 60, base + 60);
    await utimes(otherNewest, base + 600, base + 600);

    const scoped = await findLatestStateFile(cwdDir, '*.jsonl');
    assert.equal(scoped?.path, cwdNew, 'scoped scan returns the cwd dir newest file');

    const unscoped = await findLatestStateFile(tempDir, '*.jsonl');
    assert.equal(unscoped?.path, otherNewest, 'the unscoped walk is what picked another worker\'s file (bug shape)');

    const viaScopeFn = await findLatestStateFile(join(scopeStateDirForCwd(tempDir, CWD), cwdToClaudeProjectDir(CWD)), '*.jsonl');
    assert.equal(viaScopeFn?.path, cwdNew, 'scoping keeps the scan on the dispatch cwd project dir');
  });
});
