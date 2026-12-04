import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, chmod, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDraftInEditor, quoteSpawnPath } from '../src/commands/approve.js';

/**
 * AI-294: `pa approve --edit` spawned `spawn(editor, [skill.path], { shell:
 * true, stdio: 'inherit' })` with the draft path RAW. A draft (or PA_HOME)
 * under a spaced path word-split at the shell: cmd/sh tried to run the first
 * whitespace token and the editor never opened the draft. The fix quotes the
 * path argument (and only it — the shell:true + stdio:inherit + visible
 * window shape stays, per its documented exception as the deliberate
 * interactive-editor spawn). These tests assert the REAL spawned argv via a
 * stub editor that dumps what it received — no real editor launch.
 */

let scriptDir: string;

beforeEach(async () => {
  scriptDir = join(tmpdir(), `pa-test-approve-editor-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(scriptDir, { recursive: true });
});

afterEach(async () => {
  await rm(scriptDir, { recursive: true, force: true }).catch(() => {});
});

async function writeEditorStub(name: string, resultFile: string): Promise<string> {
  // Shell-level %1/$1 dump: echoes the first TWO received arguments in
  // bracketed form, so argument splitting is observable (%* would show the
  // raw tail and hide the split; a .mjs document does not execute via cmd).
  const path = join(scriptDir, `${name}${process.platform === 'win32' ? '.cmd' : '.sh'}`);
  if (process.platform === 'win32') {
    await writeFile(path, `@echo off\r\necho [%~1]>>"${resultFile}"\r\necho [%~2]>>"${resultFile}"\r\n`, 'utf8');
  } else {
    await writeFile(path, `#!/bin/sh\necho "[$1]" >> "${resultFile}"\necho "[$2]" >> "${resultFile}"\n`, 'utf8');
    await chmod(path, 0o755);
  }
  return path;
}

describe('quoteSpawnPath (AI-294)', () => {
  it('tame path passes through byte-identical (unquoted)', () => {
    assert.equal(quoteSpawnPath('C:\\Users\\me\\.pa\\skill-drafts\\x\\draft.md'), 'C:\\Users\\me\\.pa\\skill-drafts\\x\\draft.md');
  });

  it('spaced path gets quoted', () => {
    if (process.platform === 'win32') {
      assert.equal(quoteSpawnPath('C:\\my drafts\\x\\draft.md'), '"C:\\my drafts\\x\\draft.md"');
    } else {
      assert.equal(quoteSpawnPath('/my drafts/x/draft.md'), "'/my drafts/x/draft.md'");
    }
  });

  it('an already fully-quoted spaced path is not re-quoted', () => {
    const pre = process.platform === 'win32' ? '"C:\\my drafts\\x\\d.md"' : "'/my drafts/x/d.md'";
    assert.equal(quoteSpawnPath(pre), pre);
  });
});

describe('openDraftInEditor (AI-294: spaced draft path)', () => {
  it('a spaced draft path arrives at the editor intact as ONE argument', async () => {
    const resultFile = join(scriptDir, 'editor-argv.json');
    const stub = await writeEditorStub('editor-stub', resultFile);
    const spacedDraft = join(scriptDir, 'my draft space', 'draft.md');
    await mkdir(join(scriptDir, 'my draft space'), { recursive: true });

    // The stub command itself stays a plain unquoted space-free path (a
    // spaced stub dir would exercise AI-282's command quoting instead; here
    // the PATH ARGUMENT is the defect under test).
    await openDraftInEditor(stub, spacedDraft);

    const received = await readFile(resultFile, 'utf8').catch(() => '');
    const lines = received.split(/\r?\n/).filter((l) => l.length > 0);
    assert.equal(
      lines[0],
      `[${spacedDraft}]`,
      `editor must receive the spaced draft path as ONE argument, got: ${JSON.stringify(lines)}`
    );
    assert.equal(lines[1], '[]', `there must be exactly ONE argument, got: ${JSON.stringify(lines)}`);
  });
});
